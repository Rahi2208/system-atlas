import express from 'express';
import routes from './routes.js';

const app = express();
app.use(express.json());
app.use('/api/messages', routes);

app.listen(process.env.PORT || 3001);
