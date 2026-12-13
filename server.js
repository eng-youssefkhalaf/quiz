require('dotenv').config();
const path = require('path');
const express = require('express');
const cors = require('cors');
const { Pool } = require('pg');

const app = express();
app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: { rejectUnauthorized: false }
});

// فحص جاهزية السيرفر وقاعدة البيانات
app.get('/api/health', async (_req, res) => {
  try {
    await pool.query('SELECT 1');
    res.json({ ok: true, database: 'connected' });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// 1. بدء الجلسة: التحقق من البريد وجلب الأسئلة وبنود الاستبيان من الداتابيز
app.post('/api/start-exam', async (req, res) => {
  try {
    const studentName = (req.body.studentName || '').trim();
    const studentEmail = (req.body.studentEmail || '').trim().toLowerCase();

    if (!studentName || !studentEmail || !studentEmail.includes('@')) {
      return res.status(400).json({ error: 'يرجى إدخال الاسم الكامل والبريد الإلكتروني بشكل صحيح.' });
    }

    const existing = await pool.query(
      'SELECT id, session_status FROM exam_sessions WHERE student_email = $1',
      [studentEmail]
    );

    if (existing.rows.length > 0) {
      return res.status(409).json({
        error: 'هذا البريد الإلكتروني دخل الامتحان مسبقا ولا يمكن إعادة المحاولة.'
      });
    }

    const sessionRes = await pool.query(
      `INSERT INTO exam_sessions (student_name, student_email, session_status, status_reason)
       VALUES ($1, $2, 'in_progress', 'بدأ الطالب الاختبار')
       RETURNING id`,
      [studentName, studentEmail]
    );

    const qRes = await pool.query(
      `SELECT id, question_order, question_type, question_text, options
       FROM questions
       ORDER BY question_order ASC`
    );

    const sRes = await pool.query(
      `SELECT id, survey_order, section_type, question_text, options, is_required
       FROM survey_questions
       ORDER BY survey_order ASC`
    );

    res.json({
      sessionId: sessionRes.rows[0].id,
      questions: qRes.rows,
      surveyQuestions: sRes.rows
    });
  } catch (err) {
    console.error('Start exam error:', err);
    res.status(500).json({ error: 'حدث خطأ في السيرفر أثناء بدء الاختبار.' });
  }
});

// 2. تسليم الاختبار والاستبيان أو إغلاق الجلسة بسبب غش أو انتهاء وقت
app.post('/api/submit-exam', async (req, res) => {
  try {
    const {
      sessionId,
      studentEmail,
      quizAnswers,
      surveyAnswers,
      sessionStatus,
      statusReason
    } = req.body;

    if (!sessionId || !studentEmail) {
      return res.status(400).json({ error: 'بيانات الجلسة غير مكتملة.' });
    }

    const qRes = await pool.query(
      'SELECT id, correct_answers FROM questions ORDER BY question_order ASC'
    );

    let score = 0;
    const totalQuestions = qRes.rows.length;

    qRes.rows.forEach((q) => {
      const userAns = Array.isArray(quizAnswers?.[q.id])
        ? [...quizAnswers[q.id]].map(Number).sort((a, b) => a - b)
        : [];
      const correctAns = Array.isArray(q.correct_answers)
        ? [...q.correct_answers].map(Number).sort((a, b) => a - b)
        : [];

      if (
        userAns.length === correctAns.length &&
        userAns.every((val, idx) => val === correctAns[idx])
      ) {
        score++;
      }
    });

    const allowedStatuses = ['completed', 'cheated', 'timeout'];
    const finalStatus = allowedStatuses.includes(sessionStatus) ? sessionStatus : 'completed';

    await pool.query(
      `UPDATE exam_sessions
       SET session_status = $1,
           status_reason = $2,
           score = $3,
           total_questions = $4,
           quiz_answers = $5::jsonb,
           survey_answers = $6::jsonb,
           finished_at = NOW()
       WHERE id = $7 AND student_email = $8`,
      [
        finalStatus,
        statusReason || '',
        score,
        totalQuestions,
        JSON.stringify(quizAnswers || {}),
        JSON.stringify(surveyAnswers || {}),
        sessionId,
        studentEmail.trim().toLowerCase()
      ]
    );

    res.json({
      message: 'تم حفظ النتيجة والبيانات بنجاح',
      score,
      totalQuestions,
      sessionStatus: finalStatus
    });
  } catch (err) {
    console.error('Submit exam error:', err);
    res.status(500).json({ error: 'فشل حفظ البيانات في قاعدة البيانات.' });
  }
});

// 3. عرض جميع الجلسات والنتائج وحالات الغش وإجابات الاستبيان
app.get('/api/admin/results', async (req, res) => {
  if (!process.env.ADMIN_KEY || req.query.key !== process.env.ADMIN_KEY) {
    return res.status(401).json({ error: 'غير مصرح لك بالوصول.' });
  }

  try {
    const result = await pool.query(
      `SELECT id, student_name, student_email, session_status, status_reason,
              score, total_questions, quiz_answers, survey_answers, started_at, finished_at
       FROM exam_sessions
       ORDER BY started_at DESC`
    );
    res.json(result.rows);
  } catch (err) {
    console.error('Admin results error:', err);
    res.status(500).json({ error: 'خطأ في جلب النتائج.' });
  }
});

// 4. ملخص الاستبيان وآراء الطلاب في المادة والسكشن
app.get('/api/admin/survey-summary', async (req, res) => {
  if (!process.env.ADMIN_KEY || req.query.key !== process.env.ADMIN_KEY) {
    return res.status(401).json({ error: 'غير مصرح لك بالوصول.' });
  }

  try {
    const sQuestions = await pool.query(
      'SELECT id, survey_order, section_type, question_text, options FROM survey_questions ORDER BY survey_order ASC'
    );
    const sessions = await pool.query(
      `SELECT student_name, student_email, session_status, score, total_questions, survey_answers
       FROM exam_sessions`
    );

    const statusCounts = { completed: 0, cheated: 0, timeout: 0, in_progress: 0 };
    const summaryByQuestion = {};
    const openComments = [];

    sQuestions.rows.forEach((sq) => {
      summaryByQuestion[sq.id] = {
        question_text: sq.question_text,
        section_type: sq.section_type,
        counts: {}
      };
    });

    sessions.rows.forEach((row) => {
      if (statusCounts[row.session_status] !== undefined) {
        statusCounts[row.session_status]++;
      }

      const ansObj = row.survey_answers || {};
      sQuestions.rows.forEach((sq) => {
        const val = ansObj[sq.id];
        if (!val) return;

        if (sq.section_type === 'textarea') {
          openComments.push({
            student_name: row.student_name,
            question_text: sq.question_text,
            answer: val
          });
        } else {
          summaryByQuestion[sq.id].counts[val] = (summaryByQuestion[sq.id].counts[val] || 0) + 1;
        }
      });
    });

    res.json({
      total_sessions: sessions.rows.length,
      status_counts: statusCounts,
      ratings_and_choices_summary: Object.values(summaryByQuestion),
      open_comments: openComments
    });
  } catch (err) {
    console.error('Survey summary error:', err);
    res.status(500).json({ error: 'خطأ في تجميع بيانات الاستبيان.' });
  }
});

// إرجاع صفحة الفرونت إند لأي مسار غير /api
app.get('*', (_req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`Server running on port ${PORT}`);
});
