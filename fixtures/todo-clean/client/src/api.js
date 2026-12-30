const headers = { 'Content-Type': 'application/json' };

export async function getTodos() {
  const res = await fetch('/api/todos');
  return res.json();
}

export async function addTodo(todo) {
  const res = await fetch('/api/todos', { method: 'POST', headers, body: JSON.stringify(todo) });
  return res.json();
}

export async function toggleTodo(id, patch) {
  const res = await fetch(`/api/todos/${id}`, {
    method: 'PUT',
    headers,
    body: JSON.stringify(patch),
  });
  return res.json();
}

export async function removeTodo(id) {
  const res = await fetch(`/api/todos/${id}`, { method: 'DELETE' });
  return res.json();
}
