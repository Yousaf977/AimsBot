import React from 'react';
import ReactDOM from 'react-dom/client';
// Before App: page styles (dashboard.css, chat.css) must come after the base.
import './styles.css';
import App from './App.jsx';
import { registerServiceWorker } from './notifications.js';

registerServiceWorker();

ReactDOM.createRoot(document.getElementById('root')).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);
