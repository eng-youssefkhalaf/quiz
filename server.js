require('dotenv').config();
const path = require('path');
const express = require('express');
const cors = require('cors');
const multer = require('multer');
const pdfParse = require('pdf-parse');
const { Pool } = require('pg');

const app = express();
app.use(cors());
app.use(express.json({ limit: '15mb' }));
app.use(express.urlencoded({ extended: true }));
app.use(express.static(path.join(__dirname, 'public')));

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl:
    process.env.NODE_ENV === 'production' || process.env.DB_SSL === 'true'
      ? { rejectUnauthorized: false }
      : false
});

// إعداد multer لاستقبال ملفات PDF في الذاكرة
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 20 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    if (
      file.mimetype === 'application/pdf' ||
      file.originalname.toLowerCase().endsWith('.pdf')
    ) {
      cb(null, true);
    } else {
      cb(new Error('يرجى رفع ملف بصيغة PDF فقط.'));
    }
  }
});

function verifyAdmin(req, res) {
  const expectedKey = (process.env.ADMIN_KEY || '').trim();
  const providedKey = String(req.query.key || req.headers['x-admin-key'] || '').trim();

  if (!expectedKey || providedKey !== expectedKey) {
    res.status(401).json({ error: 'مفتاح الأدمن غير صحيح.' });
    return false;
  }
  return true;
}

function shuffleArray(arr) {
  const copy = [...arr];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

function normalizeAnswers(rawList, options) {
  if (!Array.isArray(rawList)) return [];
  const opts = Array.isArray(options) ? options : [];
  return rawList
    .map((val) => {
      if (typeof val === 'number') {
        return opts[val] !== undefined ? String(opts[val]) : '';
      }
      return val !== undefined && val !== null ? String(val) : '';
    })
    .filter((v) => v.trim() !== '');
}

function calculateStudentGrade(quizAnswers, questions) {
  let score = 0;
  let maxPossibleScore = 0;

  questions.forEach((q) => {
    const qPoints = Number(q.points) || 1;
    maxPossibleScore += qPoints;

    const userTexts = normalizeAnswers(quizAnswers?.[q.id], q.options);
    const correctTexts = normalizeAnswers(q.correct_answers, q.options);

    const sortedUser = [...new Set(userTexts)].sort();
    const sortedCorrect = [...new Set(correctTexts)].sort();

    if (
      sortedUser.length === sortedCorrect.length &&
      sortedUser.every((val, idx) => val === sortedCorrect[idx])
    ) {
      score += qPoints;
    }
  });

  return { score, totalPoints: maxPossibleScore };
}

// تنظيف وتطبيع النص العربي المستخرج من PDF
function normalizePdfText(rawText) {
  return String(rawText || '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .replace(/[٠-٩]/g, (d) => String('٠١٢٣٤٥٦٧٨٩'.indexOf(d)))
    .replace(/[۰-۹]/g, (d) => String('۰۱۲۳۴۵٦٧٨٩'.indexOf(d)))
    .replace(/[\u064B-\u065F\u0670]/g, '')
    .replace(/[إأآا]/g, 'ا')
    .replace(/[ \t]+/g, ' ')
    .replace(/Page\s+\d+\s+of\s+\d+/gi, '')
    .trim();
}

// استخراج الأسئلة والاختيارات والإجابة الصحيحة من Buffer ملف PDF
async function parseQuestionsFromPdfBuffer(pdfBuffer) {
  const parsed = await pdfParse(pdfBuffer);
  const cleanText = normalizePdfText(parsed.text);

  if (!cleanText) {
    return [];
  }

  const questionRegex =
    /سؤال\s*:?\s*(\d+)\s*:?\s*([\s\S]*?)(?=(?:\n\s*سؤال\s*:?\s*\d+)|$)/g;

  const questions = [];
  let match;

  while ((match = questionRegex.exec(cleanText)) !== null) {
    const questionNumber = Number(match[1]);
    const block = match[2].trim();

    const answerMatch = block.match(
      /(?:الاجابه\s*الصحيحه|الإجابة\s*الصحيحة)\s*:?\s*([\s\S]*?)$/i
    );
    const correctAnswer = answerMatch ? answerMatch[1].trim() : null;

    const beforeAnswer = answerMatch
      ? block.slice(0, answerMatch.index).trim()
      : block;

    const optionRegex = /(?:^|\n)\s*\.?\s*(\d+)\s*\.?\s+([^\n]+)/g;
    const options = [];
    let firstOptionIndex = beforeAnswer.length;
    let optMatch;

    while ((optMatch = optionRegex.exec(beforeAnswer)) !== null) {
      if (optMatch.index < firstOptionIndex) {
        firstOptionIndex = optMatch.index;
      }
      options.push({
        number: Number(optMatch[1]),
        text: optMatch[2].trim()
      });
    }

    const questionText = beforeAnswer
      .slice(0, firstOptionIndex)
      .replace(/\s+/g, ' ')
      .trim();

    if (questionText) {
      questions.push({
        number: questionNumber,
        question: questionText,
        options,
        correctAnswer
      });
    }
  }

  return questions;
}

app.get('/api/health', async (_req, res) => {
  try {
    await pool.query('SELECT 1');
    res.json({ ok: true, database: 'connected' });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// استخراج الأسئلة من ملف PDF مرفوع وحفظها في كويز محدد (اختياري عبر quizId)
app.post('/api/admin/parse-pdf', upload.single('pdf'), async (req, res) => {
  if (!verifyAdmin(req, res)) return;

  try {
    if (!req.file || !req.file.buffer) {
      return res.status(400).json({
        error: 'لم يتم استلام ملف PDF. أرسل الملف تحت اسم الحقل (pdf).'
      });
    }

    const extractedQuestions = await parseQuestionsFromPdfBuffer(req.file.buffer);

    if (!extractedQuestions.length) {
      return res.status(400).json({
        error:
          'لم يتم العثور على أسئلة واضحة داخل ملف الـ PDF. تأكد أن الملف نصي وليس صوراً ممسوحة.'
      });
    }

    const targetQuizId = req.body?.quizId ? Number(req.body.quizId) : null;
    const saveToDb = String(req.body?.saveToDb || '').toLowerCase() === 'true';
    let insertedCount = 0;

    if (saveToDb && targetQuizId) {
      const orderRes = await pool.query(
        'SELECT COALESCE(MAX(question_order), 0) AS max_order FROM questions WHERE quiz_id = $1',
        [targetQuizId]
      );
      let currentOrder = Number(orderRes.rows[0].max_order) || 0;

      for (const item of extractedQuestions) {
        currentOrder += 1;
        const optionTexts = item.options.map((o) => o.text);
        const correctAnswers = item.correctAnswer ? [item.correctAnswer] : [];

        if (optionTexts.length >= 2 && correctAnswers.length > 0) {
          await pool.query(
            `INSERT INTO questions (quiz_id, question_order, question_type, question_text, options, correct_answers, points)
             VALUES ($1, $2, 'mcq', $3, $4::jsonb, $5::jsonb, 1)`,
            [
              targetQuizId,
              currentOrder,
              item.question,
              JSON.stringify(optionTexts),
              JSON.stringify(correctAnswers)
            ]
          );
          insertedCount += 1;
        }
      }
    }

    return res.json({
      ok: true,
      fileName: req.file.originalname,
      count: extractedQuestions.length,
      insertedCount,
      questions: extractedQuestions
    });
  } catch (err) {
    console.error('Parse PDF error:', err);
    return res.status(500).json({
      error: err.message || 'حدث خطأ أثناء معالجة ملف الـ PDF.'
    });
  }
});

// جلب قائمة الكويزات المتاحة للطالب (بدون كلمة السر)
app.get('/api/quizzes', async (_req, res) => {
  try {
    const qRes = await pool.query(
      `SELECT id, title, duration_minutes
       FROM quizzes
       WHERE is_active = TRUE
       ORDER BY id ASC`
    );
    res.json({ quizzes: qRes.rows });
  } catch (err) {
    console.error('Get quizzes error:', err);
    res.status(500).json({ error: 'تعذر جلب قائمة الكويزات.' });
  }
});

// 1. بدء الامتحان: التحقق من اختيار الكويز وكلمة سر الكويز
app.post('/api/start-exam', async (req, res) => {
  try {
    const quizId = Number(req.body.quizId);
    const quizPassword = String(req.body.quizPassword || '').trim();
    const studentName = String(req.body.studentName || '').trim();
    const studentEmail = String(req.body.studentEmail || '').trim().toLowerCase();
    const studentPassword = String(req.body.studentPassword || '').trim();

    if (!quizId) {
      return res.status(400).json({ error: 'يرجى اختيار الكويز المطلوب.' });
    }

    if (!quizPassword) {
      return res.status(400).json({ error: 'يرجى إدخال كلمة السر الخاصة بالكويز.' });
    }

    if (!studentName || !studentEmail || !studentEmail.includes('@') || studentPassword.length < 4) {
      return res.status(400).json({
        error: 'يرجى إدخال الاسم الكامل، البريد الإلكتروني، وكلمة مرور شخصية لا تقل عن 4 أحرف/أرقام.'
      });
    }

    const quizRes = await pool.query(
      `SELECT id, title, access_password, duration_minutes, is_active
       FROM quizzes
       WHERE id = $1`,
      [quizId]
    );

    if (quizRes.rows.length === 0 || !quizRes.rows[0].is_active) {
      return res.status(404).json({ error: 'الكويز المختار غير متاح حالياً.' });
    }

    const quiz = quizRes.rows[0];
    if (String(quiz.access_password || '').trim() !== quizPassword) {
      return res.status(401).json({ error: 'كلمة السر الخاصة بهذا الكويز غير صحيحة.' });
    }

    const existing = await pool.query(
      'SELECT id FROM exam_sessions WHERE student_email = $1 AND quiz_id = $2',
      [studentEmail, quizId]
    );

    if (existing.rows.length > 0) {
      return res.status(409).json({
        error: 'هذا البريد الإلكتروني دخل هذا الكويز مسبقاً. يمكنك مراجعة نتيجتك من صفحة النتائج بعد اعتمادها.'
      });
    }

    const sessionRes = await pool.query(
      `INSERT INTO exam_sessions (student_name, student_email, student_password, quiz_id, session_status, status_reason)
       VALUES ($1, $2, $3, $4, 'in_progress', 'بدأ الطالب الاختبار')
       RETURNING id`,
      [studentName, studentEmail, studentPassword, quizId]
    );

    const qRes = await pool.query(
      `SELECT id, quiz_id, question_order, question_type, question_text, options, points
       FROM questions
       WHERE quiz_id = $1
       ORDER BY RANDOM()`,
      [quizId]
    );

    const shuffledQuestions = qRes.rows.map((q) => ({
      ...q,
      options: Array.isArray(q.options) ? shuffleArray(q.options) : []
    }));

    const sRes = await pool.query(
      `SELECT id, survey_order, section_type, question_text, options, is_required
       FROM survey_questions
       ORDER BY survey_order ASC`
    );

    res.json({
      sessionId: sessionRes.rows[0].id,
      quizId: quiz.id,
      quizTitle: quiz.title,
      durationMinutes: Number(quiz.duration_minutes) || 20,
      questions: shuffledQuestions,
      surveyQuestions: sRes.rows
    });
  } catch (err) {
    console.error('Start exam error:', err);
    res.status(500).json({ error: 'حدث خطأ في السيرفر أثناء بدء الاختبار.' });
  }
});

// 2. تسليم الامتحان وحساب الدرجة حسب أسئلة هذا الكويز فقط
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

    const sessionCheck = await pool.query(
      'SELECT id, quiz_id FROM exam_sessions WHERE id = $1 AND student_email = $2',
      [sessionId, studentEmail.trim().toLowerCase()]
    );

    if (sessionCheck.rows.length === 0) {
      return res.status(404).json({ error: 'الجلسة غير موجودة.' });
    }

    const sessionQuizId = sessionCheck.rows[0].quiz_id;

    const qRes = sessionQuizId
      ? await pool.query(
          'SELECT id, options, correct_answers, points FROM questions WHERE quiz_id = $1 ORDER BY question_order ASC',
          [sessionQuizId]
        )
      : await pool.query(
          'SELECT id, options, correct_answers, points FROM questions ORDER BY question_order ASC'
        );

    const { score, totalPoints } = calculateStudentGrade(quizAnswers, qRes.rows);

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
        totalPoints,
        JSON.stringify(quizAnswers || {}),
        JSON.stringify(surveyAnswers || {}),
        sessionId,
        studentEmail.trim().toLowerCase()
      ]
    );

    res.json({
      message: 'تم حفظ إجاباتك بنجاح. ستظهر نتيجتك التفصيلية فور اعتمادها من المدرس.',
      sessionStatus: finalStatus
    });
  } catch (err) {
    console.error('Submit exam error:', err);
    res.status(500).json({ error: 'فشل حفظ البيانات في قاعدة البيانات.' });
  }
});

// 3. إعادة التصحيح الشامل (لكويز محدد أو لكل الكويزات)
app.post('/api/admin/regrade-all', async (req, res) => {
  if (!verifyAdmin(req, res)) return;

  try {
    const targetQuizId = req.body?.quizId ? Number(req.body.quizId) : null;

    const [qRes, sRes] = await Promise.all([
      pool.query('SELECT id, quiz_id, options, correct_answers, points FROM questions'),
      targetQuizId
        ? pool.query('SELECT id, quiz_id, quiz_answers FROM exam_sessions WHERE quiz_id = $1', [targetQuizId])
        : pool.query('SELECT id, quiz_id, quiz_answers FROM exam_sessions')
    ]);

    const allQuestions = qRes.rows;
    const targetSessions = sRes.rows;

    for (const session of targetSessions) {
      const quizQuestions = session.quiz_id
        ? allQuestions.filter((q) => Number(q.quiz_id) === Number(session.quiz_id))
        : allQuestions;

      const { score, totalPoints } = calculateStudentGrade(session.quiz_answers, quizQuestions);
      await pool.query(
        'UPDATE exam_sessions SET score = $1, total_questions = $2 WHERE id = $3',
        [score, totalPoints, session.id]
      );
    }

    res.json({
      ok: true,
      message: `تمت إعادة تصحيح وتحديث درجات (${targetSessions.length}) جلسة بنجاح.`
    });
  } catch (err) {
    console.error('Regrade all error:', err);
    res.status(500).json({ error: 'حدث خطأ أثناء إعادة تصحيح الإجابات.' });
  }
});

// 4. صفحة نتيجة الطالب
app.post('/api/student-result', async (req, res) => {
  try {
    const email = String(req.body.studentEmail || '').trim().toLowerCase();
    const password = String(req.body.studentPassword || '').trim();
    const requestedQuizId = req.body.quizId ? Number(req.body.quizId) : null;

    if (!email || !password) {
      return res.status(400).json({ error: 'يرجى إدخال البريد الإلكتروني وكلمة المرور.' });
    }

    const sessionRes = requestedQuizId
      ? await pool.query(
          `SELECT s.id, s.student_name, s.student_email, s.student_password, s.quiz_id,
                  s.result_released, s.session_status, s.status_reason, s.score,
                  s.total_questions, s.quiz_answers, s.started_at, s.finished_at,
                  q.title AS quiz_title
           FROM exam_sessions s
           LEFT JOIN quizzes q ON q.id = s.quiz_id
           WHERE s.student_email = $1 AND s.quiz_id = $2
           ORDER BY s.id DESC LIMIT 1`,
          [email, requestedQuizId]
        )
      : await pool.query(
          `SELECT s.id, s.student_name, s.student_email, s.student_password, s.quiz_id,
                  s.result_released, s.session_status, s.status_reason, s.score,
                  s.total_questions, s.quiz_answers, s.started_at, s.finished_at,
                  q.title AS quiz_title
           FROM exam_sessions s
           LEFT JOIN quizzes q ON q.id = s.quiz_id
           WHERE s.student_email = $1
           ORDER BY s.id DESC LIMIT 1`,
          [email]
        );

    if (sessionRes.rows.length === 0) {
      return res.status(404).json({ error: 'لا يوجد امتحان مسجل بهذه البيانات.' });
    }

    const student = sessionRes.rows[0];
    if (student.student_password !== password) {
      return res.status(401).json({ error: 'كلمة المرور غير صحيحة.' });
    }

    if (!student.result_released) {
      return res.status(403).json({
        error: 'لم يتم إعلان النتيجة بعد من قبل المدرس. يرجى المحاولة لاحقاً بعد اعتماد النتائج.'
      });
    }

    const qRes = student.quiz_id
      ? await pool.query(
          `SELECT id, quiz_id, question_order, question_type, question_text, options, correct_answers, points
           FROM questions
           WHERE quiz_id = $1
           ORDER BY question_order ASC`,
          [student.quiz_id]
        )
      : await pool.query(
          `SELECT id, quiz_id, question_order, question_type, question_text, options, correct_answers, points
           FROM questions
           ORDER BY question_order ASC`
        );

    res.json({
      student: {
        name: student.student_name,
        email: student.student_email,
        quiz_id: student.quiz_id,
        quiz_title: student.quiz_title || 'الاختبار',
        session_status: student.session_status,
        status_reason: student.status_reason,
        score: student.score,
        total_questions: student.total_questions,
        quiz_answers: student.quiz_answers || {}
      },
      questions: qRes.rows
    });
  } catch (err) {
    console.error('Student result error:', err);
    res.status(500).json({ error: 'حدث خطأ أثناء جلب النتيجة.' });
  }
});

// 5. لوحة تحكم الأدمن
app.get('/api/admin/dashboard', async (req, res) => {
  if (!verifyAdmin(req, res)) return;

  try {
    const [quizzesRes, sessionsRes, questionsRes, surveyRes] = await Promise.all([
      pool.query(
        `SELECT id, title, access_password, duration_minutes, is_active, pdf_name
         FROM quizzes
         ORDER BY id ASC`
      ),
      pool.query(
        `SELECT s.id, s.student_name, s.student_email, s.student_password, s.quiz_id,
                q.title AS quiz_title, s.result_released, s.session_status, s.status_reason,
                s.score, s.total_questions, s.quiz_answers, s.survey_answers,
                s.started_at, s.finished_at
         FROM exam_sessions s
         LEFT JOIN quizzes q ON q.id = s.quiz_id
         ORDER BY s.started_at DESC`
      ),
      pool.query(
        `SELECT id, quiz_id, question_order, question_type, question_text, options, correct_answers, points
         FROM questions
         ORDER BY question_order ASC, id ASC`
      ),
      pool.query(
        `SELECT id, survey_order, section_type, question_text, options
         FROM survey_questions
         ORDER BY survey_order ASC`
      )
    ]);

    res.json({
      quizzes: quizzesRes.rows,
      sessions: sessionsRes.rows,
      questions: questionsRes.rows,
      surveyQuestions: surveyRes.rows
    });
  } catch (err) {
    console.error('Admin dashboard error:', err);
    res.status(500).json({ error: 'فشل تحميل بيانات لوحة التحكم.' });
  }
});

// إنشاء كويز جديد
app.post('/api/admin/quizzes', async (req, res) => {
  if (!verifyAdmin(req, res)) return;

  try {
    const title = String(req.body.title || '').trim();
    const accessPassword = String(req.body.accessPassword || '').trim();
    const durationMinutes = Number(req.body.durationMinutes) || 20;
    const pdfName = req.body.pdfName ? String(req.body.pdfName).trim() : null;
    const pdfData = req.body.pdfData ? String(req.body.pdfData) : null;

    if (!title || !accessPassword || durationMinutes < 1) {
      return res.status(400).json({
        error: 'يرجى إدخال عنوان الكويز، كلمة السر الخاصة به، ومدة صحيحة بالدقائق.'
      });
    }

    const result = await pool.query(
      `INSERT INTO quizzes (title, access_password, duration_minutes, is_active, pdf_name, pdf_data)
       VALUES ($1, $2, $3, TRUE, $4, $5)
       RETURNING id, title, access_password, duration_minutes, is_active, pdf_name`,
      [title, accessPassword, durationMinutes, pdfName, pdfData]
    );

    res.json({ ok: true, quiz: result.rows[0], message: 'تم إنشاء الكويز بنجاح.' });
  } catch (err) {
    console.error('Create quiz error:', err);
    res.status(500).json({ error: 'تعذر إنشاء الكويز.' });
  }
});

// تعديل بيانات كويز
app.put('/api/admin/quizzes/:id', async (req, res) => {
  if (!verifyAdmin(req, res)) return;

  try {
    const quizId = Number(req.params.id);
    const title = String(req.body.title || '').trim();
    const accessPassword = String(req.body.accessPassword || '').trim();
    const durationMinutes = Number(req.body.durationMinutes) || 20;
    const pdfName = req.body.pdfName ? String(req.body.pdfName).trim() : null;
    const pdfData = req.body.pdfData ? String(req.body.pdfData) : null;

    if (!quizId || !title || !accessPassword) {
      return res.status(400).json({ error: 'بيانات الكويز غير مكتملة.' });
    }

    const updated = pdfData
      ? await pool.query(
          `UPDATE quizzes
           SET title = $1, access_password = $2, duration_minutes = $3, pdf_name = $4, pdf_data = $5
           WHERE id = $6
           RETURNING id, title, access_password, duration_minutes, is_active, pdf_name`,
          [title, accessPassword, durationMinutes, pdfName, pdfData, quizId]
        )
      : await pool.query(
          `UPDATE quizzes
           SET title = $1, access_password = $2, duration_minutes = $3
           WHERE id = $4
           RETURNING id, title, access_password, duration_minutes, is_active, pdf_name`,
          [title, accessPassword, durationMinutes, quizId]
        );

    if (updated.rows.length === 0) {
      return res.status(404).json({ error: 'الكويز غير موجود.' });
    }

    res.json({ ok: true, quiz: updated.rows[0], message: 'تم تحديث بيانات الكويز بنجاح.' });
  } catch (err) {
    console.error('Update quiz error:', err);
    res.status(500).json({ error: 'تعذر تحديث بيانات الكويز.' });
  }
});

// حذف كويز
app.delete('/api/admin/quizzes/:id', async (req, res) => {
  if (!verifyAdmin(req, res)) return;

  try {
    const quizId = Number(req.params.id);
    await pool.query('DELETE FROM quizzes WHERE id = $1', [quizId]);
    res.json({ ok: true, message: 'تم حذف الكويز.' });
  } catch (err) {
    console.error('Delete quiz error:', err);
    res.status(500).json({ error: 'تعذر حذف الكويز.' });
  }
});

// تحميل أو عرض ملف PDF المرتبط بكويز معين
app.get('/api/admin/quizzes/:id/pdf', async (req, res) => {
  if (!verifyAdmin(req, res)) return;

  try {
    const quizId = Number(req.params.id);
    const r = await pool.query('SELECT pdf_name, pdf_data FROM quizzes WHERE id = $1', [quizId]);
    if (r.rows.length === 0 || !r.rows[0].pdf_data) {
      return res.status(404).json({ error: 'لا يوجد ملف PDF مرفق بهذا الكويز.' });
    }

    const base64Part = String(r.rows[0].pdf_data).split(',').pop();
    const buffer = Buffer.from(base64Part, 'base64');
    const fileName = encodeURIComponent(r.rows[0].pdf_name || `quiz-${quizId}.pdf`);

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="${fileName}"`);
    res.send(buffer);
  } catch (err) {
    console.error('Get quiz PDF error:', err);
    res.status(500).json({ error: 'تعذر فتح ملف PDF.' });
  }
});

// إضافة سؤال جديد لكويز محدد
app.post('/api/admin/questions', async (req, res) => {
  if (!verifyAdmin(req, res)) return;

  try {
    const quizId = Number(req.body.quizId);
    const questionType = req.body.questionType === 'checkbox' ? 'checkbox' : 'mcq';
    const questionText = String(req.body.questionText || '').trim();
    const options = Array.isArray(req.body.options)
      ? req.body.options.map((o) => String(o).trim()).filter(Boolean)
      : [];
    const correctAnswers = Array.isArray(req.body.correctAnswers)
      ? req.body.correctAnswers.map((c) => String(c).trim()).filter(Boolean)
      : [];
    const points = Number(req.body.points) || 1;

    if (!quizId || !questionText || options.length < 2 || correctAnswers.length === 0) {
      return res.status(400).json({
        error: 'يرجى اختيار الكويز، كتابة نص السؤال، إدخال خيارين على الأقل، وتحديد إجابة صحيحة واحدة على الأقل.'
      });
    }

    const orderRes = await pool.query(
      'SELECT COALESCE(MAX(question_order), 0) + 1 AS next_order FROM questions WHERE quiz_id = $1',
      [quizId]
    );
    const nextOrder = orderRes.rows[0].next_order;

    const ins = await pool.query(
      `INSERT INTO questions (quiz_id, question_order, question_type, question_text, options, correct_answers, points)
       VALUES ($1, $2, $3, $4, $5::jsonb, $6::jsonb, $7)
       RETURNING id, quiz_id, question_order, question_type, question_text, options, correct_answers, points`,
      [quizId, nextOrder, questionType, questionText, JSON.stringify(options), JSON.stringify(correctAnswers), points]
    );

    res.json({ ok: true, question: ins.rows[0], message: 'تمت إضافة السؤال بنجاح.' });
  } catch (err) {
    console.error('Add question error:', err);
    res.status(500).json({ error: 'تعذر إضافة السؤال.' });
  }
});

// حذف سؤال
app.delete('/api/admin/questions/:id', async (req, res) => {
  if (!verifyAdmin(req, res)) return;

  try {
    const questionId = Number(req.params.id);
    await pool.query('DELETE FROM questions WHERE id = $1', [questionId]);
    res.json({ ok: true, message: 'تم حذف السؤال.' });
  } catch (err) {
    console.error('Delete question error:', err);
    res.status(500).json({ error: 'تعذر حذف السؤال.' });
  }
});

// 6. إظهار أو إخفاء النتيجة
app.post('/api/admin/release-results', async (req, res) => {
  if (!verifyAdmin(req, res)) return;

  try {
    const { releaseAll, studentId, quizId, released } = req.body;
    const state = Boolean(released);

    if (releaseAll && quizId) {
      await pool.query('UPDATE exam_sessions SET result_released = $1 WHERE quiz_id = $2', [
        state,
        Number(quizId)
      ]);
      return res.json({
        ok: true,
        message: state
          ? 'تم إظهار النتيجة لجميع طلاب هذا الكويز بنجاح.'
          : 'تم إخفاء النتيجة عن جميع طلاب هذا الكويز.'
      });
    }

    if (releaseAll) {
      await pool.query('UPDATE exam_sessions SET result_released = $1', [state]);
      return res.json({
        ok: true,
        message: state ? 'تم إظهار النتيجة لجميع الطلاب بنجاح.' : 'تم إخفاء النتيجة عن جميع الطلاب.'
      });
    }

    if (!studentId) {
      return res.status(400).json({ error: 'يرجى تحديد الطالب.' });
    }

    await pool.query(
      'UPDATE exam_sessions SET result_released = $1 WHERE id = $2',
      [state, studentId]
    );

    res.json({
      ok: true,
      message: state ? 'تم إظهار النتيجة للطالب.' : 'تم إخفاء النتيجة عن الطالب.'
    });
  } catch (err) {
    console.error('Release results error:', err);
    res.status(500).json({ error: 'تعذر تحديث حالة إظهار النتيجة.' });
  }
});

// معالجة أخطاء multer وباقي الأخطاء
app.use((err, _req, res, _next) => {
  console.error('Server error:', err);
  res.status(400).json({ error: err.message || 'طلب غير صالح.' });
});

// مسارات الصفحات
app.get('/results', (_req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'results.html'));
});

app.get('/admin', (_req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'admin.html'));
});

app.get(/.*/, (_req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`Server running on port ${PORT}`);
});require('dotenv').config();
const path = require('path');
const express = require('express');
const cors = require('cors');
const { Pool } = require('pg');
const pdfParse = require('pdf-parse');

const app = express();
app.use(cors());
app.use(express.json({ limit: '15mb' }));
app.use(express.static(path.join(__dirname, 'public')));

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: { rejectUnauthorized: false }
});

function verifyAdmin(req, res) {
  const expectedKey = (process.env.ADMIN_KEY || '').trim();
  const providedKey = String(req.query.key || req.headers['x-admin-key'] || '').trim();

  if (!expectedKey || providedKey !== expectedKey) {
    res.status(401).json({ error: 'مفتاح الأدمن غير صحيح.' });
    return false;
  }
  return true;
}

function shuffleArray(arr) {
  const copy = [...arr];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

function normalizeAnswers(rawList, options) {
  if (!Array.isArray(rawList)) return [];
  const opts = Array.isArray(options) ? options : [];
  return rawList
    .map((val) => {
      if (typeof val === 'number') {
        return opts[val] !== undefined ? String(opts[val]) : '';
      }
      return val !== undefined && val !== null ? String(val) : '';
    })
    .filter((v) => v.trim() !== '');
}

function calculateStudentGrade(quizAnswers, questions) {
  let score = 0;
  let maxPossibleScore = 0;

  questions.forEach((q) => {
    const qPoints = Number(q.points) || 1;
    maxPossibleScore += qPoints;

    const userTexts = normalizeAnswers(quizAnswers?.[q.id], q.options);
    const correctTexts = normalizeAnswers(q.correct_answers, q.options);

    const sortedUser = [...new Set(userTexts)].sort();
    const sortedCorrect = [...new Set(correctTexts)].sort();

    if (
      sortedUser.length === sortedCorrect.length &&
      sortedUser.every((val, idx) => val === sortedCorrect[idx])
    ) {
      score += qPoints;
    }
  });

  return { score, totalPoints: maxPossibleScore };
}

// دالة استخراج الأسئلة والاختيارات والإجابات الصحيحة من نص PDF
function parseQuestionsFromPdfText(rawText, defaultPoints = 1) {
  const lines = String(rawText || '')
    .split(/\r?\n/)
    .map((l) => l.replace(/\s+/g, ' ').trim())
    .filter((l) => l.length > 0);

  const questions = [];
  let currentQ = null;

  const questionStartRegex = /^(?:سؤال\s*\d+\s*[:\-–.]?|q\s*\d+\s*[:\-–.]?|\d+\s*[\)\-\.])\s*(.+)/i;
  const optionLineRegex = /^(?:[1-6]\s*[\.\-\)]|[أ-وa-fA-F]\s*[\.\-\)])\s*(.+)/;
  const answerLineRegex = /^(?:الإجابة\s*الصحيحة|الاجابة\s*الصحيحة|الجواب\s*الصحيح|الإجابة|الاجابة|answer)\s*[:\-–]?\s*(.+)/i;
  const sectionHeaderRegex = /^(?:أولاً|ثانيًا|ثانيا|ثالثًا|ثالثا|رابعًا|رابعا|خامسًا|خامسا|سادسًا|سادسا)\s*[:：]/;

  function finalizeQuestion() {
    if (!currentQ) return;
    if (currentQ.questionText && currentQ.options.length >= 2) {
      let matchedAnswers = [];
      if (currentQ.rawAnswer) {
        const cleanAns = currentQ.rawAnswer.replace(/^[1-6]\s*[\.\-\)]\s*/, '').trim();
        const exactMatch = currentQ.options.find(
          (opt) =>
            opt.trim() === cleanAns ||
            opt.trim().includes(cleanAns) ||
            cleanAns.includes(opt.trim())
        );

        if (exactMatch) {
          matchedAnswers = [exactMatch];
        } else {
          matchedAnswers = cleanAns
            .split(/[،,]/)
            .map((s) => s.replace(/^[1-6]\s*[\.\-\)]\s*/, '').trim())
            .filter(Boolean);
        }
      }

      questions.push({
        questionType: matchedAnswers.length > 1 ? 'checkbox' : 'mcq',
        points: Number(defaultPoints) || 1,
        questionText: currentQ.questionText.trim(),
        options: currentQ.options,
        correctAnswers: matchedAnswers
      });
    }
    currentQ = null;
  }

  for (const line of lines) {
    if (sectionHeaderRegex.test(line)) {
      continue;
    }

    const ansMatch = line.match(answerLineRegex);
    if (ansMatch) {
      if (currentQ) {
        currentQ.rawAnswer = ansMatch[1].trim();
      }
      continue;
    }

    const qMatch = line.match(questionStartRegex);
    if (qMatch) {
      finalizeQuestion();
      currentQ = {
        questionText: qMatch[1].trim(),
        options: [],
        rawAnswer: ''
      };
      continue;
    }

    const optMatch = line.match(optionLineRegex);
    if (optMatch && currentQ && !currentQ.rawAnswer) {
      currentQ.options.push(optMatch[1].trim());
      continue;
    }

    if (currentQ) {
      if (currentQ.rawAnswer) {
        currentQ.rawAnswer += ' ' + line;
      } else if (currentQ.options.length > 0) {
        const lastIdx = currentQ.options.length - 1;
        currentQ.options[lastIdx] += ' ' + line;
      } else {
        currentQ.questionText += ' ' + line;
      }
    }
  }

  finalizeQuestion();
  return questions;
}

// دالة إدخال مجموعة أسئلة دفعة واحدة داخل قاعدة البيانات
async function insertParsedQuestionsToQuiz(quizId, parsedQuestions, clientOrPool = pool) {
  if (!Array.isArray(parsedQuestions) || parsedQuestions.length === 0) {
    return 0;
  }

  const orderRes = await clientOrPool.query(
    'SELECT COALESCE(MAX(question_order), 0) AS max_order FROM questions WHERE quiz_id = $1',
    [quizId]
  );
  let nextOrder = Number(orderRes.rows[0].max_order) + 1;
  let insertedCount = 0;

  for (const q of parsedQuestions) {
    const questionText = String(q.questionText || '').trim();
    const options = Array.isArray(q.options) ? q.options.map((o) => String(o).trim()).filter(Boolean) : [];
    const correctAnswers = Array.isArray(q.correctAnswers)
      ? q.correctAnswers.map((c) => String(c).trim()).filter(Boolean)
      : [];
    const points = Number(q.points) || 1;
    const questionType = q.questionType === 'checkbox' || correctAnswers.length > 1 ? 'checkbox' : 'mcq';

    if (!questionText || options.length < 2 || correctAnswers.length === 0) {
      continue;
    }

    await clientOrPool.query(
      `INSERT INTO questions (quiz_id, question_order, question_type, question_text, options, correct_answers, points)
       VALUES ($1, $2, $3, $4, $5::jsonb, $6::jsonb, $7)`,
      [quizId, nextOrder++, questionType, questionText, JSON.stringify(options), JSON.stringify(correctAnswers), points]
    );
    insertedCount++;
  }

  return insertedCount;
}

app.get('/api/health', async (_req, res) => {
  try {
    await pool.query('SELECT 1');
    res.json({ ok: true, database: 'connected' });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// جلب قائمة الكويزات المتاحة للطالب (بدون كلمة السر)
app.get('/api/quizzes', async (_req, res) => {
  try {
    const qRes = await pool.query(
      `SELECT id, title, duration_minutes
       FROM quizzes
       WHERE is_active = TRUE
       ORDER BY id ASC`
    );
    res.json({ quizzes: qRes.rows });
  } catch (err) {
    console.error('Get quizzes error:', err);
    res.status(500).json({ error: 'تعذر جلب قائمة الكويزات.' });
  }
});

// 1. بدء الامتحان: التحقق من اختيار الكويز وكلمة سر الكويز
app.post('/api/start-exam', async (req, res) => {
  try {
    const quizId = Number(req.body.quizId);
    const quizPassword = String(req.body.quizPassword || '').trim();
    const studentName = String(req.body.studentName || '').trim();
    const studentEmail = String(req.body.studentEmail || '').trim().toLowerCase();
    const studentPassword = String(req.body.studentPassword || '').trim();

    if (!quizId) {
      return res.status(400).json({ error: 'يرجى اختيار الكويز المطلوب.' });
    }

    if (!quizPassword) {
      return res.status(400).json({ error: 'يرجى إدخال كلمة السر الخاصة بالكويز.' });
    }

    if (!studentName || !studentEmail || !studentEmail.includes('@') || studentPassword.length < 4) {
      return res.status(400).json({
        error: 'يرجى إدخال الاسم الكامل، البريد الإلكتروني، وكلمة مرور شخصية لا تقل عن 4 أحرف/أرقام.'
      });
    }

    const quizRes = await pool.query(
      `SELECT id, title, access_password, duration_minutes, is_active
       FROM quizzes
       WHERE id = $1`,
      [quizId]
    );

    if (quizRes.rows.length === 0 || !quizRes.rows[0].is_active) {
      return res.status(404).json({ error: 'الكويز المختار غير متاح حالياً.' });
    }

    const quiz = quizRes.rows[0];
    if (String(quiz.access_password || '').trim() !== quizPassword) {
      return res.status(401).json({ error: 'كلمة السر الخاصة بهذا الكويز غير صحيحة.' });
    }

    const existing = await pool.query(
      'SELECT id FROM exam_sessions WHERE student_email = $1 AND quiz_id = $2',
      [studentEmail, quizId]
    );

    if (existing.rows.length > 0) {
      return res.status(409).json({
        error: 'هذا البريد الإلكتروني دخل هذا الكويز مسبقاً. يمكنك مراجعة نتيجتك من صفحة النتائج بعد اعتمادها.'
      });
    }

    const sessionRes = await pool.query(
      `INSERT INTO exam_sessions (student_name, student_email, student_password, quiz_id, session_status, status_reason)
       VALUES ($1, $2, $3, $4, 'in_progress', 'بدأ الطالب الاختبار')
       RETURNING id`,
      [studentName, studentEmail, studentPassword, quizId]
    );

    const qRes = await pool.query(
      `SELECT id, quiz_id, question_order, question_type, question_text, options, points
       FROM questions
       WHERE quiz_id = $1
       ORDER BY RANDOM()`,
      [quizId]
    );

    const shuffledQuestions = qRes.rows.map((q) => ({
      ...q,
      options: Array.isArray(q.options) ? shuffleArray(q.options) : []
    }));

    const sRes = await pool.query(
      `SELECT id, survey_order, section_type, question_text, options, is_required
       FROM survey_questions
       ORDER BY survey_order ASC`
    );

    res.json({
      sessionId: sessionRes.rows[0].id,
      quizId: quiz.id,
      quizTitle: quiz.title,
      durationMinutes: Number(quiz.duration_minutes) || 20,
      questions: shuffledQuestions,
      surveyQuestions: sRes.rows
    });
  } catch (err) {
    console.error('Start exam error:', err);
    res.status(500).json({ error: 'حدث خطأ في السيرفر أثناء بدء الاختبار.' });
  }
});

// 2. تسليم الامتحان وحساب الدرجة حسب أسئلة هذا الكويز فقط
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

    const sessionCheck = await pool.query(
      'SELECT id, quiz_id FROM exam_sessions WHERE id = $1 AND student_email = $2',
      [sessionId, studentEmail.trim().toLowerCase()]
    );

    if (sessionCheck.rows.length === 0) {
      return res.status(404).json({ error: 'الجلسة غير موجودة.' });
    }

    const sessionQuizId = sessionCheck.rows[0].quiz_id;

    const qRes = sessionQuizId
      ? await pool.query(
          'SELECT id, options, correct_answers, points FROM questions WHERE quiz_id = $1 ORDER BY question_order ASC',
          [sessionQuizId]
        )
      : await pool.query(
          'SELECT id, options, correct_answers, points FROM questions ORDER BY question_order ASC'
        );

    const { score, totalPoints } = calculateStudentGrade(quizAnswers, qRes.rows);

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
        totalPoints,
        JSON.stringify(quizAnswers || {}),
        JSON.stringify(surveyAnswers || {}),
        sessionId,
        studentEmail.trim().toLowerCase()
      ]
    );

    res.json({
      message: 'تم حفظ إجاباتك بنجاح. ستظهر نتيجتك التفصيلية فور اعتمادها من المدرس.',
      sessionStatus: finalStatus
    });
  } catch (err) {
    console.error('Submit exam error:', err);
    res.status(500).json({ error: 'فشل حفظ البيانات في قاعدة البيانات.' });
  }
});

// 3. إعادة التصحيح الشامل (لكويز محدد أو لكل الكويزات)
app.post('/api/admin/regrade-all', async (req, res) => {
  if (!verifyAdmin(req, res)) return;

  try {
    const targetQuizId = req.body?.quizId ? Number(req.body.quizId) : null;

    const [qRes, sRes] = await Promise.all([
      pool.query('SELECT id, quiz_id, options, correct_answers, points FROM questions'),
      targetQuizId
        ? pool.query('SELECT id, quiz_id, quiz_answers FROM exam_sessions WHERE quiz_id = $1', [targetQuizId])
        : pool.query('SELECT id, quiz_id, quiz_answers FROM exam_sessions')
    ]);

    const allQuestions = qRes.rows;
    const targetSessions = sRes.rows;

    for (const session of targetSessions) {
      const quizQuestions = session.quiz_id
        ? allQuestions.filter((q) => Number(q.quiz_id) === Number(session.quiz_id))
        : allQuestions;

      const { score, totalPoints } = calculateStudentGrade(session.quiz_answers, quizQuestions);
      await pool.query(
        'UPDATE exam_sessions SET score = $1, total_questions = $2 WHERE id = $3',
        [score, totalPoints, session.id]
      );
    }

    res.json({
      ok: true,
      message: `تمت إعادة تصحيح وتحديث درجات (${targetSessions.length}) جلسة بنجاح.`
    });
  } catch (err) {
    console.error('Regrade all error:', err);
    res.status(500).json({ error: 'حدث خطأ أثناء إعادة تصحيح الإجابات.' });
  }
});

// 4. صفحة نتيجة الطالب
app.post('/api/student-result', async (req, res) => {
  try {
    const email = String(req.body.studentEmail || '').trim().toLowerCase();
    const password = String(req.body.studentPassword || '').trim();
    const requestedQuizId = req.body.quizId ? Number(req.body.quizId) : null;

    if (!email || !password) {
      return res.status(400).json({ error: 'يرجى إدخال البريد الإلكتروني وكلمة المرور.' });
    }

    const sessionRes = requestedQuizId
      ? await pool.query(
          `SELECT s.id, s.student_name, s.student_email, s.student_password, s.quiz_id,
                  s.result_released, s.session_status, s.status_reason, s.score,
                  s.total_questions, s.quiz_answers, s.started_at, s.finished_at,
                  q.title AS quiz_title
           FROM exam_sessions s
           LEFT JOIN quizzes q ON q.id = s.quiz_id
           WHERE s.student_email = $1 AND s.quiz_id = $2
           ORDER BY s.id DESC LIMIT 1`,
          [email, requestedQuizId]
        )
      : await pool.query(
          `SELECT s.id, s.student_name, s.student_email, s.student_password, s.quiz_id,
                  s.result_released, s.session_status, s.status_reason, s.score,
                  s.total_questions, s.quiz_answers, s.started_at, s.finished_at,
                  q.title AS quiz_title
           FROM exam_sessions s
           LEFT JOIN quizzes q ON q.id = s.quiz_id
           WHERE s.student_email = $1
           ORDER BY s.id DESC LIMIT 1`,
          [email]
        );

    if (sessionRes.rows.length === 0) {
      return res.status(404).json({ error: 'لا يوجد امتحان مسجل بهذه البيانات.' });
    }

    const student = sessionRes.rows[0];
    if (student.student_password !== password) {
      return res.status(401).json({ error: 'كلمة المرور غير صحيحة.' });
    }

    if (!student.result_released) {
      return res.status(403).json({
        error: 'لم يتم إعلان النتيجة بعد من قبل المدرس. يرجى المحاولة لاحقاً بعد اعتماد النتائج.'
      });
    }

    const qRes = student.quiz_id
      ? await pool.query(
          `SELECT id, quiz_id, question_order, question_type, question_text, options, correct_answers, points
           FROM questions
           WHERE quiz_id = $1
           ORDER BY question_order ASC`,
          [student.quiz_id]
        )
      : await pool.query(
          `SELECT id, quiz_id, question_order, question_type, question_text, options, correct_answers, points
           FROM questions
           ORDER BY question_order ASC`
        );

    res.json({
      student: {
        name: student.student_name,
        email: student.student_email,
        quiz_id: student.quiz_id,
        quiz_title: student.quiz_title || 'الاختبار',
        session_status: student.session_status,
        status_reason: student.status_reason,
        score: student.score,
        total_questions: student.total_questions,
        quiz_answers: student.quiz_answers || {}
      },
      questions: qRes.rows
    });
  } catch (err) {
    console.error('Student result error:', err);
    res.status(500).json({ error: 'حدث خطأ أثناء جلب النتيجة.' });
  }
});

// 5. لوحة تحكم الأدمن
app.get('/api/admin/dashboard', async (req, res) => {
  if (!verifyAdmin(req, res)) return;

  try {
    const [quizzesRes, sessionsRes, questionsRes, surveyRes] = await Promise.all([
      pool.query(
        `SELECT id, title, access_password, duration_minutes, is_active, pdf_name
         FROM quizzes
         ORDER BY id ASC`
      ),
      pool.query(
        `SELECT s.id, s.student_name, s.student_email, s.student_password, s.quiz_id,
                q.title AS quiz_title, s.result_released, s.session_status, s.status_reason,
                s.score, s.total_questions, s.quiz_answers, s.survey_answers,
                s.started_at, s.finished_at
         FROM exam_sessions s
         LEFT JOIN quizzes q ON q.id = s.quiz_id
         ORDER BY s.started_at DESC`
      ),
      pool.query(
        `SELECT id, quiz_id, question_order, question_type, question_text, options, correct_answers, points
         FROM questions
         ORDER BY question_order ASC, id ASC`
      ),
      pool.query(
        `SELECT id, survey_order, section_type, question_text, options
         FROM survey_questions
         ORDER BY survey_order ASC`
      )
    ]);

    res.json({
      quizzes: quizzesRes.rows,
      sessions: sessionsRes.rows,
      questions: questionsRes.rows,
      surveyQuestions: surveyRes.rows
    });
  } catch (err) {
    console.error('Admin dashboard error:', err);
    res.status(500).json({ error: 'فشل تحميل بيانات لوحة التحكم.' });
  }
});

// إنشاء كويز جديد (مع إمكانية استيراد الأسئلة تلقائياً من الـ PDF المرفوع)
app.post('/api/admin/quizzes', async (req, res) => {
  if (!verifyAdmin(req, res)) return;

  const client = await pool.connect();
  try {
    const title = String(req.body.title || '').trim();
    const accessPassword = String(req.body.accessPassword || '').trim();
    const durationMinutes = Number(req.body.durationMinutes) || 20;
    const pdfName = req.body.pdfName ? String(req.body.pdfName).trim() : null;
    const pdfData = req.body.pdfData ? String(req.body.pdfData) : null;
    const autoImportQuestions = Boolean(req.body.autoImportQuestions);
    const defaultPoints = Number(req.body.defaultPoints) || 1;

    if (!title || !accessPassword || durationMinutes < 1) {
      return res.status(400).json({
        error: 'يرجى إدخال عنوان الكويز، كلمة السر الخاصة به، ومدة صحيحة بالدقائق.'
      });
    }

    await client.query('BEGIN');

    const result = await client.query(
      `INSERT INTO quizzes (title, access_password, duration_minutes, is_active, pdf_name, pdf_data)
       VALUES ($1, $2, $3, TRUE, $4, $5)
       RETURNING id, title, access_password, duration_minutes, is_active, pdf_name`,
      [title, accessPassword, durationMinutes, pdfName, pdfData]
    );

    const createdQuiz = result.rows[0];
    let importedCount = 0;

    if (pdfData && autoImportQuestions) {
      const base64Part = pdfData.split(',').pop();
      const buffer = Buffer.from(base64Part, 'base64');
      const pdfResult = await pdfParse(buffer);
      const parsed = parseQuestionsFromPdfText(pdfResult.text, defaultPoints);
      importedCount = await insertParsedQuestionsToQuiz(createdQuiz.id, parsed, client);
    }

    await client.query('COMMIT');

    const msg = importedCount > 0
      ? `تم إنشاء الكويز بنجاح واستخراج وإضافة (${importedCount}) سؤالاً من ملف الـ PDF.`
      : 'تم إنشاء الكويز بنجاح.';

    res.json({ ok: true, quiz: createdQuiz, importedCount, message: msg });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('Create quiz error:', err);
    res.status(500).json({ error: 'تعذر إنشاء الكويز: ' + err.message });
  } finally {
    client.release();
  }
});

// استيراد الأسئلة والإجابات من ملف PDF إلى كويز موجود
app.post('/api/admin/quizzes/:id/import-pdf', async (req, res) => {
  if (!verifyAdmin(req, res)) return;

  const client = await pool.connect();
  try {
    const quizId = Number(req.params.id);
    const pdfData = req.body.pdfData ? String(req.body.pdfData) : '';
    const pdfName = req.body.pdfName ? String(req.body.pdfName).trim() : null;
    const defaultPoints = Number(req.body.defaultPoints) || 1;
    const replaceExisting = Boolean(req.body.replaceExisting);

    if (!quizId || !pdfData) {
      return res.status(400).json({ error: 'يرجى اختيار الكويز ورفع ملف PDF صالح.' });
    }

    const quizCheck = await client.query('SELECT id FROM quizzes WHERE id = $1', [quizId]);
    if (quizCheck.rows.length === 0) {
      return res.status(404).json({ error: 'الكويز غير موجود.' });
    }

    const base64Part = pdfData.split(',').pop();
    const buffer = Buffer.from(base64Part, 'base64');
    const pdfResult = await pdfParse(buffer);
    const parsedQuestions = parseQuestionsFromPdfText(pdfResult.text, defaultPoints);

    if (parsedQuestions.length === 0) {
      return res.status(400).json({
        error: 'لم يتم العثور على أسئلة واضحة داخل ملف الـ PDF. تأكد أن الملف نصي وليس صوراً ممسوحة.'
      });
    }

    await client.query('BEGIN');

    if (replaceExisting) {
      await client.query('DELETE FROM questions WHERE quiz_id = $1', [quizId]);
    }

    if (pdfName) {
      await client.query(
        'UPDATE quizzes SET pdf_name = $1, pdf_data = $2 WHERE id = $3',
        [pdfName, pdfData, quizId]
      );
    }

    const insertedCount = await insertParsedQuestionsToQuiz(quizId, parsedQuestions, client);

    await client.query('COMMIT');

    res.json({
      ok: true,
      importedCount: insertedCount,
      totalDetected: parsedQuestions.length,
      message: `تم استخراج وإدخال (${insertedCount}) سؤالاً بالإجابات الصحيحة في الكويز بنجاح.`
    });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('Import PDF questions error:', err);
    res.status(500).json({ error: 'حدث خطأ أثناء تحليل ملف PDF: ' + err.message });
  } finally {
    client.release();
  }
});

// تعديل بيانات كويز
app.put('/api/admin/quizzes/:id', async (req, res) => {
  if (!verifyAdmin(req, res)) return;

  try {
    const quizId = Number(req.params.id);
    const title = String(req.body.title || '').trim();
    const accessPassword = String(req.body.accessPassword || '').trim();
    const durationMinutes = Number(req.body.durationMinutes) || 20;
    const pdfName = req.body.pdfName ? String(req.body.pdfName).trim() : null;
    const pdfData = req.body.pdfData ? String(req.body.pdfData) : null;

    if (!quizId || !title || !accessPassword) {
      return res.status(400).json({ error: 'بيانات الكويز غير مكتملة.' });
    }

    const updated = pdfData
      ? await pool.query(
          `UPDATE quizzes
           SET title = $1, access_password = $2, duration_minutes = $3, pdf_name = $4, pdf_data = $5
           WHERE id = $6
           RETURNING id, title, access_password, duration_minutes, is_active, pdf_name`,
          [title, accessPassword, durationMinutes, pdfName, pdfData, quizId]
        )
      : await pool.query(
          `UPDATE quizzes
           SET title = $1, access_password = $2, duration_minutes = $3
           WHERE id = $4
           RETURNING id, title, access_password, duration_minutes, is_active, pdf_name`,
          [title, accessPassword, durationMinutes, quizId]
        );

    if (updated.rows.length === 0) {
      return res.status(404).json({ error: 'الكويز غير موجود.' });
    }

    res.json({ ok: true, quiz: updated.rows[0], message: 'تم تحديث بيانات الكويز بنجاح.' });
  } catch (err) {
    console.error('Update quiz error:', err);
    res.status(500).json({ error: 'تعذر تحديث بيانات الكويز.' });
  }
});

// حذف كويز
app.delete('/api/admin/quizzes/:id', async (req, res) => {
  if (!verifyAdmin(req, res)) return;

  try {
    const quizId = Number(req.params.id);
    await pool.query('DELETE FROM quizzes WHERE id = $1', [quizId]);
    res.json({ ok: true, message: 'تم حذف الكويز.' });
  } catch (err) {
    console.error('Delete quiz error:', err);
    res.status(500).json({ error: 'تعذر حذف الكويز.' });
  }
});

// تحميل أو عرض ملف PDF المرتبط بكويز معين
app.get('/api/admin/quizzes/:id/pdf', async (req, res) => {
  if (!verifyAdmin(req, res)) return;

  try {
    const quizId = Number(req.params.id);
    const r = await pool.query('SELECT pdf_name, pdf_data FROM quizzes WHERE id = $1', [quizId]);
    if (r.rows.length === 0 || !r.rows[0].pdf_data) {
      return res.status(404).json({ error: 'لا يوجد ملف PDF مرفق بهذا الكويز.' });
    }

    const base64Part = String(r.rows[0].pdf_data).split(',').pop();
    const buffer = Buffer.from(base64Part, 'base64');
    const fileName = encodeURIComponent(r.rows[0].pdf_name || `quiz-${quizId}.pdf`);

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="${fileName}"`);
    res.send(buffer);
  } catch (err) {
    console.error('Get quiz PDF error:', err);
    res.status(500).json({ error: 'تعذر فتح ملف PDF.' });
  }
});

// إضافة سؤال جديد لكويز محدد
app.post('/api/admin/questions', async (req, res) => {
  if (!verifyAdmin(req, res)) return;

  try {
    const quizId = Number(req.body.quizId);
    const questionType = req.body.questionType === 'checkbox' ? 'checkbox' : 'mcq';
    const questionText = String(req.body.questionText || '').trim();
    const options = Array.isArray(req.body.options)
      ? req.body.options.map((o) => String(o).trim()).filter(Boolean)
      : [];
    const correctAnswers = Array.isArray(req.body.correctAnswers)
      ? req.body.correctAnswers.map((c) => String(c).trim()).filter(Boolean)
      : [];
    const points = Number(req.body.points) || 1;

    if (!quizId || !questionText || options.length < 2 || correctAnswers.length === 0) {
      return res.status(400).json({
        error: 'يرجى اختيار الكويز، كتابة نص السؤال، إدخال خيارين على الأقل، وتحديد إجابة صحيحة واحدة على الأقل.'
      });
    }

    const orderRes = await pool.query(
      'SELECT COALESCE(MAX(question_order), 0) + 1 AS next_order FROM questions WHERE quiz_id = $1',
      [quizId]
    );
    const nextOrder = orderRes.rows[0].next_order;

    const ins = await pool.query(
      `INSERT INTO questions (quiz_id, question_order, question_type, question_text, options, correct_answers, points)
       VALUES ($1, $2, $3, $4, $5::jsonb, $6::jsonb, $7)
       RETURNING id, quiz_id, question_order, question_type, question_text, options, correct_answers, points`,
      [quizId, nextOrder, questionType, questionText, JSON.stringify(options), JSON.stringify(correctAnswers), points]
    );

    res.json({ ok: true, question: ins.rows[0], message: 'تمت إضافة السؤال بنجاح.' });
  } catch (err) {
    console.error('Add question error:', err);
    res.status(500).json({ error: 'تعذر إضافة السؤال.' });
  }
});

// حذف سؤال
app.delete('/api/admin/questions/:id', async (req, res) => {
  if (!verifyAdmin(req, res)) return;

  try {
    const questionId = Number(req.params.id);
    await pool.query('DELETE FROM questions WHERE id = $1', [questionId]);
    res.json({ ok: true, message: 'تم حذف السؤال.' });
  } catch (err) {
    console.error('Delete question error:', err);
    res.status(500).json({ error: 'تعذر حذف السؤال.' });
  }
});

// 6. إظهار أو إخفاء النتيجة
app.post('/api/admin/release-results', async (req, res) => {
  if (!verifyAdmin(req, res)) return;

  try {
    const { releaseAll, studentId, quizId, released } = req.body;
    const state = Boolean(released);

    if (releaseAll && quizId) {
      await pool.query('UPDATE exam_sessions SET result_released = $1 WHERE quiz_id = $2', [
        state,
        Number(quizId)
      ]);
      return res.json({
        ok: true,
        message: state
          ? 'تم إظهار النتيجة لجميع طلاب هذا الكويز بنجاح.'
          : 'تم إخفاء النتيجة عن جميع طلاب هذا الكويز.'
      });
    }

    if (releaseAll) {
      await pool.query('UPDATE exam_sessions SET result_released = $1', [state]);
      return res.json({
        ok: true,
        message: state ? 'تم إظهار النتيجة لجميع الطلاب بنجاح.' : 'تم إخفاء النتيجة عن جميع الطلاب.'
      });
    }

    if (!studentId) {
      return res.status(400).json({ error: 'يرجى تحديد الطالب.' });
    }

    await pool.query(
      'UPDATE exam_sessions SET result_released = $1 WHERE id = $2',
      [state, studentId]
    );

    res.json({
      ok: true,
      message: state ? 'تم إظهار النتيجة للطالب.' : 'تم إخفاء النتيجة عن الطالب.'
    });
  } catch (err) {
    console.error('Release results error:', err);
    res.status(500).json({ error: 'تعذر تحديث حالة إظهار النتيجة.' });
  }
});

// مسارات الصفحات
app.get('/results', (_req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'results.html'));
});

app.get('/admin', (_req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'admin.html'));
});

app.get(/.*/, (_req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`Server running on port ${PORT}`);
});
