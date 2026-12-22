import React from 'react';
import ReactDOM from 'react-dom/client';
import Chatbot from './components/Chatbot';
import './styles/Chatbot.css';

const root = ReactDOM.createRoot(
  document.getElementById('root') as HTMLElement
);

root.render(
  <React.StrictMode>
    <Chatbot />
  </React.StrictMode>
);
