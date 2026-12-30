import express from 'express';
import v1 from './v1.js';

const app = express();
app.use('/api/v1', v1);
export default app;
