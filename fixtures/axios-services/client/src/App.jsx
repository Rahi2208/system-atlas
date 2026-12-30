import React from 'react';
import { svc } from './services/items.js';

export default function App() {
  return <button onClick={() => svc.getAll()}>{svc.label()}</button>;
}
