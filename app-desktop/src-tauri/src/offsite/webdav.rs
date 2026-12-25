// WebDAV over HTTPS. The certificate is judged during the TLS handshake, so the
// password is only sent to a server that is trusted.

use super::{local_file_error, name, OffsiteError, RemoteFile, RemoteStore, Result};
use reqwest::blocking::{Body, Client, Request, RequestBuilder, Response};
use reqwest::{Method, Url};
use rustls::client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier};
use rustls::client::WebPkiServerVerifier;
use rustls::crypto::CryptoProvider;
use rustls::pki_types::{CertificateDer, ServerName, UnixTime};
use rustls::{DigitallySignedStruct, SignatureScheme};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::io::{Read, Write};
use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::Duration;

const CONNECT_TIMEOUT: Duration = Duration::from_secs(15);
const ANSWER_TIMEOUT_SECS: u64 = 60;
/// Slowest transfer that is still waited for.
const MIN_BYTES_PER_SEC: u64 = 64 * 1024;
const MAX_LISTING: u64 = 16 * 1024 * 1024;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct WebdavConfig {
    pub url: String,
    pub username: String,
}

impl WebdavConfig {
    /// Same rules as for the server's own copy (app/server/offsite/webdav.ts).
    pub fn checked(self) -> Result<Self> {
        let mut url = Url::parse(self.url.trim()).map_err(|_| {
            OffsiteError::new("Bitte eine vollständige WebDAV-Adresse angeben, zum Beispiel https://nas:5006/sicherung.")
        })?;
        if url.scheme() != "https" {
            return Err(OffsiteError::new(
                "WebDAV ist nur über https möglich, sonst ginge das Kennwort unverschlüsselt durchs Netz.",
            ));
        }
        if !url.username().is_empty() || url.password().is_some() || url.query().is_some() || url.fragment().is_some() {
            return Err(OffsiteError::new("Die Adresse darf keine Zugangsdaten oder Zusätze enthalten."));
        }
        let username = self.username.trim().to_string();
        if username.is_empty() || username.contains(':') || username.chars().any(char::is_control) {
            return Err(OffsiteError::new("Bitte einen gültigen Benutzernamen angeben."));
        }
        let path = format!("{}/", url.path().trim_end_matches('/'));
        url.set_path(&path);
        Ok(Self { url: url.to_string(), username })
    }
}

/// Accepts a certificate of a public authority or the one the user confirmed.
#[derive(Debug)]
struct Verifier {
    public: Arc<WebPkiServerVerifier>,
    provider: Arc<CryptoProvider>,
    confirmed: Option<String>,
    refused: Arc<Mutex<Option<String>>>,
}

fn fingerprint_of(cert: &CertificateDer<'_>) -> String {
    let hex: Vec<String> = Sha256::digest(cert.as_ref()).iter().map(|b| format!("{b:02X}")).collect();
    hex.join(":")
}

impl ServerCertVerifier for Verifier {
    fn verify_server_cert(
        &self,
        end_entity: &CertificateDer<'_>,
        intermediates: &[CertificateDer<'_>],
        server_name: &ServerName<'_>,
        ocsp_response: &[u8],
        now: UnixTime,
    ) -> std::result::Result<ServerCertVerified, rustls::Error> {
        let fingerprint = fingerprint_of(end_entity);
        if self.confirmed.as_deref() == Some(fingerprint.as_str()) {
            return Ok(ServerCertVerified::assertion());
        }
        self.public
            .verify_server_cert(end_entity, intermediates, server_name, ocsp_response, now)
            .inspect_err(|_| {
                if let Ok(mut refused) = self.refused.lock() {
                    *refused = Some(fingerprint);
                }
            })
    }

    // The signatures prove that the server owns the key; they are always checked.
    fn verify_tls12_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> std::result::Result<HandshakeSignatureValid, rustls::Error> {
        let algorithms = &self.provider.signature_verification_algorithms;
        rustls::crypto::verify_tls12_signature(message, cert, dss, algorithms)
    }

    fn verify_tls13_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> std::result::Result<HandshakeSignatureValid, rustls::Error> {
        let algorithms = &self.provider.signature_verification_algorithms;
        rustls::crypto::verify_tls13_signature(message, cert, dss, algorithms)
    }

    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.provider.signature_verification_algorithms.supported_schemes()
    }
}

fn describe_status(status: u16) -> String {
    match status {
        401 => "Anmeldung am NAS abgelehnt. Benutzername und Kennwort prüfen.".into(),
        403 => "Der NAS-Benutzer darf in diesem Ordner nicht schreiben.".into(),
        404 | 409 => "Der Ordner oder die Datei wurde auf dem NAS nicht gefunden.".into(),
        507 => "Auf dem NAS ist kein Platz mehr.".into(),
        405 | 501 => "Unter dieser Adresse antwortet kein WebDAV-Dienst.".into(),
        300..=399 => "Die Adresse leitet weiter. Bitte die endgültige WebDAV-Adresse eintragen.".into(),
        _ => format!("Das NAS meldet einen Fehler (HTTP {status})."),
    }
}

/// Reads our own files out of a PROPFIND answer. Servers use different XML
/// prefixes; our names consist of characters that are never escaped.
fn parse_listing(xml: &str) -> Vec<RemoteFile> {
    let mut files: Vec<RemoteFile> = Vec::new();
    let mut current: Option<usize> = None;
    for piece in xml.split('<').skip(1) {
        let Some((tag, text)) = piece.split_once('>') else { continue };
        let tag = tag.split_whitespace().next().unwrap_or("");
        match tag.rsplit(':').next().unwrap_or("").to_ascii_lowercase().as_str() {
            _ if tag.starts_with('/') => {}
            "href" => {
                let name = text.trim().rsplit('/').next().unwrap_or("");
                current = None;
                if name::parse(name).is_some() && !files.iter().any(|f| f.name == name) {
                    files.push(RemoteFile { name: name.to_string(), size: None });
                    current = Some(files.len() - 1);
                }
            }
            "getcontentlength" => {
                if let Some(index) = current {
                    files[index].size = text.trim().parse().ok();
                }
            }
            _ => {}
        }
    }
    files
}

fn time_for(bytes: u64) -> Duration {
    Duration::from_secs(ANSWER_TIMEOUT_SECS + bytes / MIN_BYTES_PER_SEC)
}

pub struct WebdavStore {
    client: Client,
    base: Url,
    username: String,
    password: String,
    refused: Arc<Mutex<Option<String>>>,
}

impl WebdavStore {
    pub fn new(config: &WebdavConfig, password: &str, confirmed: Option<String>) -> Result<Self> {
        let setup = |e: &dyn std::fmt::Display| OffsiteError::new(format!("Die Übertragung ließ sich nicht starten ({e})."));
        let base = Url::parse(&config.url).map_err(|e| setup(&e))?;
        let provider = Arc::new(rustls::crypto::aws_lc_rs::default_provider());
        let roots = rustls::RootCertStore { roots: webpki_roots::TLS_SERVER_ROOTS.to_vec() };
        let public = WebPkiServerVerifier::builder_with_provider(Arc::new(roots), provider.clone())
            .build()
            .map_err(|e| setup(&e))?;
        let refused = Arc::new(Mutex::new(None));
        let verifier = Verifier { public, provider: provider.clone(), confirmed, refused: refused.clone() };
        let tls = rustls::ClientConfig::builder_with_provider(provider)
            .with_safe_default_protocol_versions()
            .map_err(|e| setup(&e))?
            .dangerous()
            .with_custom_certificate_verifier(Arc::new(verifier))
            .with_no_client_auth();
        let client = Client::builder()
            .tls_backend_preconfigured(tls)
            .https_only(true)
            .http1_only()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(CONNECT_TIMEOUT)
            .build()
            .map_err(|e| setup(&e))?;
        Ok(Self { client, base, username: config.username.clone(), password: password.to_string(), refused })
    }

    fn address(&self, name: &str) -> Result<Url> {
        self.base.join(name).map_err(|_| OffsiteError::new("Die WebDAV-Adresse ist ungültig."))
    }

    fn request(&self, method: &'static str, url: Url) -> RequestBuilder {
        let method = Method::from_bytes(method.as_bytes()).unwrap_or(Method::GET);
        self.client.request(method, url).basic_auth(&self.username, Some(&self.password)).timeout(time_for(0))
    }

    fn describe(&self, e: &reqwest::Error) -> OffsiteError {
        if let Some(fingerprint) = self.refused.lock().ok().and_then(|mut r| r.take()) {
            return OffsiteError {
                message: "Das Zertifikat des NAS ist nicht bekannt oder hat sich geändert. Bitte die Verbindung testen und den Fingerabdruck bestätigen.".into(),
                fingerprint: Some(fingerprint),
            };
        }
        OffsiteError::new(if e.is_timeout() {
            "Das NAS antwortet nicht (Zeitüberschreitung)."
        } else {
            "Das NAS ist per WebDAV nicht erreichbar."
        })
    }

    fn send(&self, request: reqwest::Result<Request>) -> Result<Response> {
        let response = request.and_then(|r| self.client.execute(r)).map_err(|e| self.describe(&e))?;
        let status = response.status();
        if !status.is_success() {
            return Err(OffsiteError::new(describe_status(status.as_u16())));
        }
        Ok(response)
    }
}

impl RemoteStore for WebdavStore {
    fn list(&mut self) -> Result<Vec<RemoteFile>> {
        let body = r#"<?xml version="1.0" encoding="utf-8"?><propfind xmlns="DAV:"><prop><resourcetype/><getcontentlength/></prop></propfind>"#;
        let request = self
            .request("PROPFIND", self.base.clone())
            .header("Depth", "1")
            .header("Content-Type", "application/xml")
            .body(body);
        let response = self.send(request.build())?;
        // A plain web page answers 200; only 207 is a listing.
        if response.status().as_u16() != 207 {
            return Err(OffsiteError::new(describe_status(405)));
        }
        let mut xml = Vec::new();
        response
            .take(MAX_LISTING)
            .read_to_end(&mut xml)
            .map_err(|_| OffsiteError::new("Die Antwort des NAS ist unvollständig."))?;
        Ok(parse_listing(&String::from_utf8_lossy(&xml)))
    }

    fn put(&mut self, local: &Path, name: &str) -> Result<()> {
        let file = std::fs::File::open(local).map_err(local_file_error)?;
        let size = file.metadata().map_err(local_file_error)?.len();
        let request = self
            .request("PUT", self.address(name)?)
            .header("Content-Type", "application/octet-stream")
            .timeout(time_for(size))
            .body(Body::sized(file, size));
        self.send(request.build()).map(|_| ())
    }

    fn get(&mut self, name: &str, max_size: u64, local: &Path) -> Result<()> {
        let mut file = std::fs::File::create(local).map_err(local_file_error)?;
        let request = self.request("GET", self.address(name)?).timeout(time_for(max_size));
        let mut response = self.send(request.build())?;
        let mut buffer = vec![0u8; 64 * 1024];
        let mut total = 0u64;
        loop {
            let n = response
                .read(&mut buffer)
                .map_err(|_| OffsiteError::new("Die Verbindung zum NAS ist beim Laden abgebrochen."))?;
            if n == 0 {
                return Ok(());
            }
            total += n as u64;
            if total > max_size {
                return Err(OffsiteError::new("Die Datei auf dem NAS ist größer als erwartet."));
            }
            file.write_all(&buffer[..n]).map_err(local_file_error)?;
        }
    }

    fn rename(&mut self, from: &str, to: &str) -> Result<()> {
        let request = self
            .request("MOVE", self.address(from)?)
            .header("Destination", self.address(to)?.as_str())
            .header("Overwrite", "T");
        self.send(request.build()).map(|_| ())
    }

    fn remove(&mut self, name: &str) -> Result<()> {
        self.send(self.request("DELETE", self.address(name)?).build()).map(|_| ())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use rustls::pki_types::{pem::PemObject, PrivateKeyDer};
    use std::collections::BTreeMap;
    use std::io::{BufRead, BufReader};

    struct Nas {
        url: String,
        fingerprint: String,
        /// Request lines and Authorization headers the server got to see.
        seen: Arc<Mutex<Vec<String>>>,
    }

    /// Small WebDAV server with a self-signed certificate; user "ben", password "geheim".
    fn nas() -> Nas {
        let dir = tempfile::tempdir().expect("tempdir");
        let (key, cert) = (dir.path().join("key.pem"), dir.path().join("cert.pem"));
        let made = std::process::Command::new("openssl")
            .args(["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes"])
            .args(["-days", "1", "-subj", "/CN=test-nas", "-keyout"])
            .arg(&key)
            .arg("-out")
            .arg(&cert)
            .output()
            .expect("openssl");
        assert!(made.status.success());
        let cert = CertificateDer::from_pem_file(&cert).expect("cert");
        let key = PrivateKeyDer::from_pem_file(&key).expect("key");
        let fingerprint = fingerprint_of(&cert);
        let provider = Arc::new(rustls::crypto::aws_lc_rs::default_provider());
        let tls = Arc::new(
            rustls::ServerConfig::builder_with_provider(provider)
                .with_safe_default_protocol_versions()
                .expect("versions")
                .with_no_client_auth()
                .with_single_cert(vec![cert], key)
                .expect("server config"),
        );
        let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind");
        let url = format!("https://127.0.0.1:{}/dav", listener.local_addr().expect("addr").port());
        let seen = Arc::new(Mutex::new(Vec::new()));
        let log = seen.clone();
        std::thread::spawn(move || {
            let mut files: BTreeMap<String, Vec<u8>> = BTreeMap::new();
            for socket in listener.incoming().flatten() {
                let conn = rustls::ServerConnection::new(tls.clone()).expect("conn");
                let mut stream = BufReader::new(rustls::StreamOwned::new(conn, socket));
                let _ = answer(&mut stream, &mut files, &log);
            }
        });
        Nas { url, fingerprint, seen }
    }

    /// One request per connection.
    fn answer<S: Read + Write>(
        stream: &mut BufReader<S>,
        files: &mut BTreeMap<String, Vec<u8>>,
        seen: &Mutex<Vec<String>>,
    ) -> std::io::Result<()> {
        let mut line = String::new();
        stream.read_line(&mut line)?;
        let mut head = BTreeMap::new();
        loop {
            let mut header = String::new();
            stream.read_line(&mut header)?;
            let Some((key, value)) = header.trim().split_once(": ") else { break };
            head.insert(key.to_ascii_lowercase(), value.to_string());
        }
        let length = head.get("content-length").and_then(|l| l.parse().ok()).unwrap_or(0);
        let mut body = vec![0; length];
        stream.read_exact(&mut body)?;
        let auth = head.get("authorization").cloned().unwrap_or_default();
        seen.lock().expect("seen").push(format!("{} {auth}", line.trim()));

        let mut words = line.split_whitespace();
        let (method, path) = (words.next().unwrap_or(""), words.next().unwrap_or(""));
        let file = |p: &str| p.rsplit('/').next().unwrap_or("").to_string();
        let name = file(path);
        let (status, content) = match method {
            _ if auth != "Basic YmVuOmdlaGVpbQ==" => (401, vec![]),
            _ if path.starts_with("/moved") => (302, vec![]),
            _ if path.starts_with("/web") => (200, b"<html></html>".to_vec()),
            _ if !path.starts_with("/dav/") => (404, vec![]),
            "PROPFIND" => {
                let rows: String = files
                    .iter()
                    .map(|(n, c)| format!("<D:response><D:href>/dav/{n}</D:href><D:propstat><D:prop><D:getcontentlength>{}</D:getcontentlength></D:prop></D:propstat></D:response>", c.len()))
                    .collect();
                (207, format!("<D:multistatus xmlns:D=\"DAV:\"><D:response><D:href>/dav/</D:href></D:response>{rows}</D:multistatus>").into_bytes())
            }
            "PUT" => {
                files.insert(name, body);
                (201, vec![])
            }
            "GET" => files.get(&name).map_or((404, vec![]), |c| (200, c.clone())),
            "DELETE" => files.remove(&name).map_or((404, vec![]), |_| (204, vec![])),
            "MOVE" => match files.remove(&name) {
                Some(content) => {
                    files.insert(file(&head["destination"]), content);
                    (201, vec![])
                }
                None => (404, vec![]),
            },
            _ => (405, vec![]),
        };
        let out = stream.get_mut();
        write!(out, "HTTP/1.1 {status} X\r\nConnection: close\r\nLocation: https://127.0.0.1:1/\r\nContent-Length: {}\r\n\r\n", content.len())?;
        out.write_all(&content)?;
        out.flush()
    }

    fn store(nas: &Nas, path: &str, password: &str, confirmed: Option<&str>) -> WebdavStore {
        let config = WebdavConfig { url: nas.url.replace("/dav", path), username: "ben".into() }.checked().expect("config");
        WebdavStore::new(&config, password, confirmed.map(str::to_string)).expect("store")
    }

    #[test]
    fn transfers_after_the_certificate_is_confirmed() {
        let nas = nas();
        let err = store(&nas, "/dav", "geheim", None).list().expect_err("unknown certificate");
        assert_eq!(err.fingerprint.as_deref(), Some(nas.fingerprint.as_str()));
        let other = "00:".repeat(31) + "00";
        let changed = store(&nas, "/dav", "geheim", Some(&other)).list().expect_err("changed certificate");
        assert_eq!(changed.fingerprint.as_deref(), Some(nas.fingerprint.as_str()));
        assert!(nas.seen.lock().expect("seen").is_empty(), "nothing may be sent before");

        super::super::exercise(&mut store(&nas, "/dav", "geheim", Some(&nas.fingerprint)));
    }

    #[test]
    fn explains_errors_and_follows_no_redirect() {
        let nas = nas();
        let message = |path: &str, password: &str| {
            store(&nas, path, password, Some(&nas.fingerprint)).list().expect_err("must fail").message
        };
        let wrong = message("/dav", "falsches-Kennwort");
        assert!(wrong.starts_with("Anmeldung am NAS abgelehnt"), "{wrong}");
        assert!(message("/fehlt", "geheim").starts_with("Der Ordner oder die Datei"));
        assert!(message("/moved", "geheim").starts_with("Die Adresse leitet weiter"));
        assert!(message("/web", "geheim").starts_with("Unter dieser Adresse antwortet kein WebDAV"));
        assert_eq!(nas.seen.lock().expect("seen").len(), 4);
    }

    #[test]
    fn checks_the_settings() {
        let config = |url: &str, username: &str| WebdavConfig { url: url.into(), username: username.into() }.checked();
        assert_eq!(config(" https://nas:5006/home/Büro ", "ben").expect("valid").url, "https://nas:5006/home/B%C3%BCro/");
        for (url, user) in [
            ("nas:5006/home", "ben"),
            ("http://nas/home", "ben"),
            ("https://ben:pw@nas/home", "ben"),
            ("https://nas/home?x=1", "ben"),
            ("https://nas/home", ""),
            ("https://nas/home", "a:b"),
        ] {
            assert!(config(url, user).is_err(), "{url}");
        }
    }

    #[test]
    fn reads_listings_of_different_servers() {
        let name = "livault-app-PC-0a1b2c3d-2026-12-23T10-15-00-123Z.db";
        let xml = format!(
            "<?xml version=\"1.0\"?><multistatus xmlns=\"DAV:\"><response><href>https://nas/x/{name}</href>
             <propstat><prop><getcontentlength xmlns:b=\"urn:x\">42</getcontentlength></prop></propstat></response>
             <response><href>/x/urlaub.jpg</href><propstat><prop><getcontentlength>7</getcontentlength></prop></propstat></response></multistatus>"
        );
        assert_eq!(parse_listing(&xml), vec![RemoteFile { name: name.into(), size: Some(42) }]);
    }
}
