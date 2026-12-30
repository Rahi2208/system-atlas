import React, { useState } from 'react';
import MessageList from './MessageList.jsx';
import MessageForm from './MessageForm.jsx';

export default function App() {
  const [version, setVersion] = useState(0);
  return (
    <main>
      <h1>Team chat</h1>
      <MessageList version={version} />
      <MessageForm onSent={() => setVersion((v) => v + 1)} />
    </main>
  );
}
