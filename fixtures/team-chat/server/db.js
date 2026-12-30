import Database from 'better-sqlite3';

const db = new Database('chat.db');

db.exec(
  'CREATE TABLE IF NOT EXISTS messages (id INTEGER PRIMARY KEY AUTOINCREMENT, author TEXT NOT NULL, text TEXT NOT NULL)',
);

export default db;
