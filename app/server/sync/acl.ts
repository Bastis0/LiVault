// Access-control module for license entries (Task 5, Phase 1 Server-Sync).
//
// Spec section 3 / 11:
// - read:  admin OR own entry OR owner IS NULL (legacy stock data) OR
//          visibility='group' OR a share (direct user share OR group share
//          via user_groups). Shares grant read regardless of the entry's
//          visibility column value.
// - edit:  admin OR own entry OR (hasPermission('licenses.edit') AND a
//          can_edit=1 share — direct user or group). The permission check
//          is the coarse role gate: a can_edit share must NOT unlock edits
//          for users whose role group lacks licenses.edit.
//
// canRead/canEdit answer for ONE row and visibleLicenseSql answers for the
// list path. Both derive from ONE shared SQL fragment builder
// (buildVisibilityFragment) so the two paths cannot drift apart.
//
// The fragments reference licenses columns unqualified, matching the
// existing `SELECT ... FROM licenses WHERE 1=1` chain style — callers must
// therefore query the licenses table WITHOUT an alias.
import { getDb } from '../database.js';
import { hasPermission } from '../auth.js';
import type { SqlValue } from './changelog.js';

export interface AclUser {
  userId: number;
  isAdmin: boolean;
}

/** SQL predicate plus its bind parameters. */
interface AclFragment {
  sql: string;
  params: SqlValue[];
}

export function getAclUser(userId: number): AclUser {
  const row = getDb().prepare('SELECT is_admin FROM users WHERE id = ?').get(userId) as
    | { is_admin: number }
    | undefined;
  if (!row) {
    throw new Error(`getAclUser: user ${userId} does not exist`);
  }
  return { userId, isAdmin: !!row.is_admin };
}

// --- Shared rule fragments ------------------------------------------------
// Every clause is written so that the unqualified `id` in the IN-subqueries
// refers to the outer licenses table (the subqueries only select
// es.license_id), which keeps them valid in both the list path and the
// single-row queries below.

function ownerClause(user: AclUser): AclFragment {
  return { sql: 'owner_user_id = ?', params: [user.userId] };
}

// Legacy stock data: rows without an owner stay visible to everyone.
function legacyNullOwnerClause(): AclFragment {
  return { sql: 'owner_user_id IS NULL', params: [] };
}

function groupVisibilityClause(): AclFragment {
  return { sql: "visibility = 'group'", params: [] };
}

// Direct user share; read level ignores can_edit, edit level requires 1.
function directShareClause(user: AclUser, requireEdit: boolean): AclFragment {
  return {
    sql: requireEdit
      ? 'id IN (SELECT es.license_id FROM entry_shares es WHERE es.user_id = ? AND es.can_edit = 1)'
      : 'id IN (SELECT es.license_id FROM entry_shares es WHERE es.user_id = ?)',
    params: [user.userId]
  };
}

// Group share through the user's group memberships (user_groups);
// read level ignores can_edit, edit level requires 1.
function groupShareClause(user: AclUser, requireEdit: boolean): AclFragment {
  return {
    sql: requireEdit
      ? 'id IN (SELECT es.license_id FROM entry_shares es JOIN user_groups ug ON ug.group_id = es.group_id WHERE ug.user_id = ? AND es.can_edit = 1)'
      : 'id IN (SELECT es.license_id FROM entry_shares es JOIN user_groups ug ON ug.group_id = es.group_id WHERE ug.user_id = ?)',
    params: [user.userId]
  };
}

/**
 * Single source of truth for BOTH access paths ('read' and 'edit').
 * Returns the unqualified predicate over the licenses table; the caller
 * decides between wrapping it for the WHERE-chain or for a one-row query.
 */
function buildVisibilityFragment(mode: 'read' | 'edit', user: AclUser): AclFragment {
  // Admin shortcut: an always-true predicate so callers need no branch.
  if (user.isAdmin) {
    return { sql: '1=1', params: [] };
  }

  const clauses: AclFragment[] = [ownerClause(user)];

  if (mode === 'read') {
    clauses.push(
      legacyNullOwnerClause(),
      groupVisibilityClause(),
      directShareClause(user, false),
      groupShareClause(user, false)
    );
  } else {
    // Role gate (spec section 11): shares may grant edit only when the
    // user's own role group carries licenses.edit. Owner and admin paths
    // stay above the gate (owner self-edit is allowed regardless).
    if (hasPermission(user.userId, 'licenses.edit')) {
      clauses.push(directShareClause(user, true), groupShareClause(user, true));
    }
    // Without the permission only the owner clause remains.
  }

  return {
    sql: clauses.map(c => `(${c.sql})`).join(' OR '),
    params: clauses.flatMap(c => c.params)
  };
}

// --- Public API ------------------------------------------------------------

/**
 * List-path fragment, appended to the existing 'WHERE 1=1' chain:
 * ' AND (' + fragment + ')'. For admin it is ' AND (1=1)'.
 */
export function visibleLicenseSql(user: AclUser): { sql: string; params: SqlValue[] } {
  const f = buildVisibilityFragment('read', user);
  return { sql: ` AND (${f.sql})`, params: f.params };
}

/**
 * Answers for ONE license row. The row's owner/visibility are read from
 * the database (keyed by license.id), so this helper always agrees with
 * visibleLicenseSql for the same user.
 */
export function canRead(
  user: AclUser,
  license: { id: number; owner_user_id: number | null; visibility: string | null }
): boolean {
  const f = buildVisibilityFragment('read', user);
  return matchesLicenseRow(license.id, f);
}

/**
 * Answers for ONE license row; same mechanics as canRead, with the
 * role-gated 'edit' predicate.
 */
export function canEdit(
  user: AclUser,
  license: { id: number; owner_user_id: number | null; visibility: string | null }
): boolean {
  const f = buildVisibilityFragment('edit', user);
  return matchesLicenseRow(license.id, f);
}

function matchesLicenseRow(licenseId: number, f: AclFragment): boolean {
  const row = getDb().prepare(
    `SELECT COUNT(*) AS c FROM licenses WHERE id = ? AND (${f.sql})`
  ).get(licenseId, ...f.params) as { c: number };
  return row.c > 0;
}
