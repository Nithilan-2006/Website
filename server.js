// server.js (updated - robust handling for subjects/faculty schema differences)
require('dotenv').config();
const express = require('express');
const path = require('path');
const session = require('express-session');
const bcrypt = require('bcryptjs');
const pool = require('./db');

const app = express();
const PORT = process.env.PORT || 3000;

app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'views'));

app.use(express.urlencoded({ extended: true }));
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

app.use(session({
  secret: process.env.SESSION_SECRET || 'dev-secret',
  resave: false,
  saveUninitialized: false,
  cookie: { maxAge: 1000 * 60 * 60 * 2 } // 2 hours
}));

// helpers
function ensureLoggedIn(req, res, next) {
  if (req.session && req.session.user) return next();
  res.redirect('/login');
}
function ensureRole(role) {
  return (req, res, next) => {
    if (req.session && req.session.user && req.session.user.role === role) return next();
    res.status(403).send('Forbidden');
  };
}

// utility to check if a given column exists in a table
async function hasColumn(table, column) {
  try {
    // safe: table is internal/trusted string; column is passed as param
    const [rows] = await pool.query(`SHOW COLUMNS FROM \`${table}\` LIKE ?`, [column]);
    return rows.length > 0;
  } catch (err) {
    console.error('hasColumn error:', err);
    return false;
  }
}

// utility to check if a table exists
async function tableExists(table) {
  try {
    const [rows] = await pool.query('SHOW TABLES LIKE ?', [table]);
    return rows.length > 0;
  } catch (err) {
    console.error('tableExists error:', err);
    return false;
  }
}

// Root route
app.get('/', (req, res) => {
  if (req.session && req.session.user) {
    const role = req.session.user.role;
    if (role === 'admin') return res.redirect('/admin');
    if (role === 'teacher') return res.redirect('/teacher');
    return res.redirect('/student');
  }
  res.render('welcome');
});

// LOGIN routes
app.get('/login', (req, res) => {
  res.render('login', { error: null });
});

app.post('/login', async (req, res) => {
  try {
    const { email, password, role } = req.body;
    const [rows] = await pool.execute('SELECT * FROM users WHERE email = ? AND role = ?', [email, role]);
    if (rows.length === 0) return res.render('login', { error: 'Invalid credentials' });

    const user = rows[0];
    const match = await bcrypt.compare(password, user.password);
    if (!match) return res.render('login', { error: 'Invalid credentials' });

    req.session.user = { id: user.id, email: user.email, role: user.role };
    if (user.role === 'teacher') return res.redirect('/teacher');
    if (user.role === 'admin') return res.redirect('/admin');
    return res.redirect('/student');
  } catch (err) {
    console.error(err);
    res.render('login', { error: 'Server error' });
  }
});

app.get('/logout', (req, res) => {
  req.session.destroy(() => res.redirect('/login'));
});

// teacher dashboard: view + add subjects
app.get('/teacher', ensureLoggedIn, ensureRole('teacher'), async (req, res) => {
  try {
    // detect which columns/tables exist so we can compose the correct query
    const hasFacultyId = await hasColumn('subjects', 'faculty_id');
    const hasFacultyText = await hasColumn('subjects', 'faculty');
    const hasCreatedAt = await hasColumn('subjects', 'created_at');
    const facultyTableExists = await tableExists('faculty');

    let subjectsQuery;
    if (hasFacultyId && facultyTableExists) {
      // join to faculty to get name
      subjectsQuery = `
        SELECT s.*, f.name AS faculty
        FROM subjects s
        LEFT JOIN faculty f ON s.faculty_id = f.id
        ORDER BY ${hasCreatedAt ? 's.created_at DESC' : 's.subject_name ASC'}
      `;
      const [subjects] = await pool.query(subjectsQuery);
      return res.render('teacher', { user: req.session.user, subjects });
    } else {
      // no faculty table or no faculty_id column: select fields directly
      subjectsQuery = `SELECT * FROM subjects ORDER BY ${hasCreatedAt ? 'created_at DESC' : 'subject_name ASC'}`;
      const [subjects] = await pool.query(subjectsQuery);
      // if the column is named faculty_id and there's no faculty table, we'll not have faculty name;
      // teacher.ejs expects 'faculty' property; we can map faculty_id -> null for safety
      const mapped = subjects.map(s => {
        if (!('faculty' in s) && ('faculty_id' in s)) {
          s.faculty = null; // don't break the template
        }
        return s;
      });
      return res.render('teacher', { user: req.session.user, subjects: mapped });
    }
  } catch (err) {
    console.error('Error fetching subjects for teacher:', err);
    return res.status(500).send('Server error');
  }
});

app.post('/subjects/add', ensureLoggedIn, ensureRole('teacher'), async (req, res) => {
  const { subjectName, subjectCode, faculty, time } = req.body;

  try {
    const hasFacultyId = await hasColumn('subjects', 'faculty_id');
    const hasFacultyText = await hasColumn('subjects', 'faculty');
    const facultyTableExists = await tableExists('faculty');

    if (hasFacultyId) {
      // If a faculty table exists, use it to look up/insert faculty and set faculty_id
      let facultyId = null;
      if (faculty && facultyTableExists) {
        const [fRows] = await pool.execute('SELECT id FROM faculty WHERE name = ? LIMIT 1', [faculty]);
        if (fRows.length > 0) facultyId = fRows[0].id;
        else {
          const [insertRes] = await pool.execute('INSERT INTO faculty (name) VALUES (?)', [faculty]);
          facultyId = insertRes.insertId;
        }
      }

      // Try inserting with faculty_id (may be null)
      await pool.execute(
        'INSERT INTO subjects (subject_name, subject_code, time, faculty_id) VALUES (?, ?, ?, ?)',
        [subjectName, subjectCode || null, time || null, facultyId]
      );
      return res.redirect('/teacher');
    } else if (hasFacultyText) {
      // subjects has a faculty text column; insert directly
      await pool.execute(
        'INSERT INTO subjects (subject_name, subject_code, time, faculty) VALUES (?, ?, ?, ?)',
        [subjectName, subjectCode || null, time || null, faculty || null]
      );
      return res.redirect('/teacher');
    } else {
      // neither faculty_id nor faculty columns exist - insert minimal fields
      // If the subjects table does not have subject_code/time columns either this will throw and be logged
      await pool.execute(
        'INSERT INTO subjects (subject_name, subject_code, time) VALUES (?, ?, ?)',
        [subjectName, subjectCode || null, time || null]
      );
      return res.redirect('/teacher');
    }
  } catch (err) {
    // Detailed logging so you can inspect the actual DB error in server console
    console.error('Error adding subject:', err);
    // return a 500 with a clear message in server logs; we keep the existing simple client message
    return res.status(500).send('Failed to add subject');
  }
});

// student dashboard: view subjects + submit feedback
app.get('/student', ensureLoggedIn, ensureRole('student'), async (req, res) => {
  try {
    const hasFacultyId = await hasColumn('subjects', 'faculty_id');
    const facultyTableExists = await tableExists('faculty');
    let subjects;
    if (hasFacultyId && facultyTableExists) {
      const [rows] = await pool.query(`
        SELECT s.*, f.name AS faculty
        FROM subjects s
        LEFT JOIN faculty f ON s.faculty_id = f.id
        ORDER BY s.subject_name ASC
      `);
      subjects = rows;
    } else {
      const [rows] = await pool.query('SELECT * FROM subjects ORDER BY subject_name ASC');
      subjects = rows.map(s => {
        if (!('faculty' in s) && ('faculty_id' in s)) s.faculty = null;
        return s;
      });
    }
    res.render('student', { user: req.session.user, subjects });
  } catch (err) {
    console.error('Error fetching subjects for student:', err);
    res.status(500).send('Server error');
  }
});

app.post('/feedback', ensureLoggedIn, ensureRole('student'), async (req, res) => {
  try {
    const { subject_id, rating, review } = req.body;
    await pool.execute(
      'INSERT INTO feedback (user_id, subject_id, rating, review) VALUES (?, ?, ?, ?)',
      [req.session.user.id, subject_id, rating || null, review || null]
    );
    res.redirect('/student');
  } catch (err) {
    console.error('Error adding feedback:', err);
    res.status(500).send('Server error');
  }
});

app.listen(PORT, () => console.log(`Server running: http://localhost:${PORT}`));
