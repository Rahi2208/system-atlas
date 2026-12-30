import { Router } from 'express';

const router = Router();
let todos = [];
let nextId = 1;

router.get('/', (req, res) => {
  res.json(todos);
});

router.post('/', (req, res) => {
  const todo = { id: nextId++, title: req.body.title, done: false };
  todos.push(todo);
  res.status(201).json(todo);
});

router.put('/:id', (req, res) => {
  const todo = todos.find((t) => t.id === Number(req.params.id));
  if (!todo) {
    res.status(404).json({ error: 'not found' });
    return;
  }
  Object.assign(todo, req.body);
  res.json(todo);
});

router.delete('/:id', (req, res) => {
  todos = todos.filter((t) => t.id !== Number(req.params.id));
  res.json({ ok: true });
});

export default router;
