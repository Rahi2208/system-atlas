export async function getMessages() {
  const res = await fetch('/api/messages');
  return res.json();
}

export async function sendMessage(message) {
  const res = await fetch('/api/messages', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(message),
  });
  return res.json();
}

export async function deleteMessage(id) {
  const res = await fetch(`/api/messages/${id}`, { method: 'DELETE' });
  // BUG (on purpose, the 204 bug): the server answers 204 with no body, so res.json() throws.
  return res.json();
}
