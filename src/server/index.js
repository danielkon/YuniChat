// Запуск без приложения: npm start.

import { startServer } from './server.js';

const port = Number(process.env.PORT) || 5173;
await startServer(port);
console.log(`YuniChat: http://localhost:${port}/`);
