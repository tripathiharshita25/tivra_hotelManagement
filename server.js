'use strict';
const { migrate, close } = require('./src/db');
const { seedIfEmpty } = require('./src/seed');
const { createServer } = require('./src/app');

migrate();      // tables bana/update karo
seedIfEmpty();  // pehli baar demo data (production mein SEED_PASSWORD chahiye)
const PORT = process.env.PORT || 3000;
const server = createServer();
server.listen(PORT, () => console.log(`TIVRA backend running on http://localhost:${PORT}  (health: /api/v1/health)`));
// Band karte waqt database safe tarike se close
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => server.close(() => { close(); process.exit(0); }));
