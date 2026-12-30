import api from './api.js';

export const svc = {
  async getAll() {
    const response = await api.get('/items');
    return response.data;
  },
  label() {
    return 'Items';
  },
};
