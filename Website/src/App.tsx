import { LandingPage } from './components/LandingPage';
import './index.css';

function App() {
  return (
    <LandingPage onLoginClick={() => window.location.href = 'https://livault-app.local'} />
  );
}

export default App;
