import express from 'express';
import routes from './routes.js';

const app = express();
app.use(express.json());
// SYNTAX ERROR on purpose: the closing parenthesis is missing, so the app cannot start.
app.use('/api/notes', routes;

app.listen(process.env.PORT || 3003);
