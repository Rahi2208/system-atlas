import React, { useEffect, useState } from 'react';
import { getMessages, deleteMessage } from './api.js';

export default function MessageList({ version }) {
  const [messages, setMessages] = useState([]);

  useEffect(() => {
    getMessages().then(setMessages);
  }, [version]);

  async function onDelete(id) {
    await deleteMessage(id);
    setMessages((list) => list.filter((m) => m.id !== id));
  }

  return (
    <ul>
      {messages.map((m) => (
        <li key={m.id}>
          <b>{m.author}</b>: {m.text}
          <button onClick={() => onDelete(m.id)}>delete</button>
        </li>
      ))}
    </ul>
  );
}
