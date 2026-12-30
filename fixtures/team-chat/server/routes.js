import { Router } from 'express';
import db from './db.js';

const router = Router();

router.get('/', (req, res) => {
  const rows = db.prepare('SELECT id, author, text FROM messages ORDER BY id').all();
  res.json(rows);
});

router.post('/', (req, res) => {
  const { author, text } = req.body;
  const info = db.prepare('INSERT INTO messages (author, text) VALUES (?, ?)').run(author, text);
  res.status(201).json({ id: info.lastInsertRowid, author, text });
});

router.delete('/:id', (req, res) => {
  db.prepare('DELETE FROM messages WHERE id = ?').run(req.params.id);
  res.sendStatus(204);
});

export default router;
