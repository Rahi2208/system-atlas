import React, { useEffect, useState } from 'react';
import { getNotes, addNote } from './api.js';

export default function App() {
  const [notes, setNotes] = useState([]);

  useEffect(() => {
    getNotes().then(setNotes);
  }, []);

  async function onAdd() {
    const note = await addNote({ text: 'new note' });
    setNotes((list) => [...list, note]);
  }

  return (
    <main>
      <button onClick={onAdd}>add note</button>
      <ul>
        {notes.map((n) => (
          <li key={n.id}>{n.text}</li>
        ))}
      </ul>
    </main>
  );
}
