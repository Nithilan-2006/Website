// seed.js
require('dotenv').config();
const bcrypt = require('bcryptjs');
const pool = require('./db');

async function seed() {
  try {
    const teacherPass = await bcrypt.hash('teacher123', 10);
    const studentPass = await bcrypt.hash('student123', 10);

    await pool.execute(
      'INSERT IGNORE INTO users (email, password, role) VALUES (?, ?, ?)',
      ['teacher@edvance.test', teacherPass, 'teacher']
    );
    await pool.execute(
      'INSERT IGNORE INTO users (email, password, role) VALUES (?, ?, ?)',
      ['student@edvance.test', studentPass, 'student']
    );

    console.log('Seed complete: teacher@edvance.test / teacher123 and student@edvance.test / student123');
    process.exit(0);
  } catch (err) {
    console.error('Seed failed:', err);
    process.exit(1);
  }
}

seed();
