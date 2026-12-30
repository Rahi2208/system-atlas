import { Router } from 'express';

const router = Router();
const notes = [];

router.get('/', (req, res) => {
  res.json(notes);
});

router.post('/', (req, res) => {
  const note = { id: notes.length + 1, text: req.body.text };
  notes.push(note);
  res.status(201).json(note);
});

export default router;
