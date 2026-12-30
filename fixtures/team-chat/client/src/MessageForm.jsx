import React, { useState } from 'react';
import { sendMessage } from './api.js';

export default function MessageForm({ onSent }) {
  const [author, setAuthor] = useState('');
  const [text, setText] = useState('');

  async function onSubmit(e) {
    e.preventDefault();
    await sendMessage({ author, text });
    setText('');
    onSent();
  }

  return (
    <form onSubmit={onSubmit}>
      <input value={author} onChange={(e) => setAuthor(e.target.value)} placeholder="name" />
      <input value={text} onChange={(e) => setText(e.target.value)} placeholder="message" />
      <button type="submit">send</button>
    </form>
  );
}
