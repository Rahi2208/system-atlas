import React, { useEffect, useState } from 'react';
import { getTodos, addTodo, toggleTodo, removeTodo } from './api.js';

export default function TodoList() {
  const [todos, setTodos] = useState([]);
  const [title, setTitle] = useState('');

  useEffect(() => {
    getTodos().then(setTodos);
  }, []);

  async function onAdd() {
    const todo = await addTodo({ title });
    setTodos((list) => [...list, todo]);
    setTitle('');
  }

  async function onToggle(todo) {
    const updated = await toggleTodo(todo.id, { done: !todo.done });
    setTodos((list) => list.map((t) => (t.id === todo.id ? updated : t)));
  }

  async function onRemove(id) {
    await removeTodo(id);
    setTodos((list) => list.filter((t) => t.id !== id));
  }

  return (
    <div>
      <input value={title} onChange={(e) => setTitle(e.target.value)} />
      <button onClick={onAdd}>add</button>
      <ul>
        {todos.map((t) => (
          <li key={t.id}>
            <input type="checkbox" checked={t.done} onChange={() => onToggle(t)} />
            {t.title}
            <button onClick={() => onRemove(t.id)}>x</button>
          </li>
        ))}
      </ul>
    </div>
  );
}
