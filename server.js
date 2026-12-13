require("dotenv").config();
const path = require("path");
const express = require("express");
const cors = require("cors");
const { Pool } = require("pg");

const app = express();
app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, "public")));

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: { rejectUnauthorized: false },
});
/*
function verifyAdmin(req, res) {
  const expectedKey = process.env.ADMIN_KEY;
  const providedKey = req.query.key || req.headers["x-admin-key"];

  if (!expectedKey || providedKey !== expectedKey) {
    res.status(401).json({
      error: `مفتاح الأدمن غير صحيح | الداخل: "${providedKey ?? "غير موجود"}" | المتوقع في السيرفر: "${expectedKey ?? "غير مضبوط"}"`,
      
    });
    return false;
  }

  return true;
}
*/
function verifyAdmin(req, res) {
  const key = req.query.key || req.headers["x-admin-key"];
  if (!process.env.ADMIN_KEY || key !== process.env.ADMIN_KEY) {
    res.status(401).json({ error: "مفتاح الأدمن غير صحيح." });
    return false;
  }
  return true;
}
app.get("/api/health", async (_req, res) => {
  try {
    await pool.query("SELECT 1");
    res.json({ ok: true, database: "connected" });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// 1. بدء الامتحان: اسم + بريد + باسورد، وجلب الأسئلة عشوائيًا والاستبيان مرتبًا
app.post("/api/start-exam", async (req, res) => {
  try {
    const studentName = (req.body.studentName || "").trim();
    const studentEmail = (req.body.studentEmail || "").trim().toLowerCase();
    const studentPassword = (req.body.studentPassword || "").trim();

    if (
      !studentName ||
      !studentEmail ||
      !studentEmail.includes("@") ||
      studentPassword.length < 4
    ) {
      return res.status(400).json({
        error:
          "يرجى إدخال الاسم الكامل، البريد الإلكتروني، وكلمة مرور لا تقل عن 4 أحرف/أرقام.",
      });
    }

    const existing = await pool.query(
      "SELECT id FROM exam_sessions WHERE student_email = $1",
      [studentEmail],
    );

    if (existing.rows.length > 0) {
      return res.status(409).json({
        error:
          "هذا البريد الإلكتروني دخل الامتحان مسبقا. إذا كنت تريد معرفة نتيجتك بعد إعلانها انتقل لصفحة النتائج.",
      });
    }

    const sessionRes = await pool.query(
      `INSERT INTO exam_sessions (student_name, student_email, student_password, session_status, status_reason)
       VALUES ($1, $2, $3, 'in_progress', 'بدأ الطالب الاختبار')
       RETURNING id`,
      [studentName, studentEmail, studentPassword],
    );

    // الأسئلة عشوائية في الامتحان فقط، والاستبيان بترتيبه الثابت
    const qRes = await pool.query(
      `SELECT id, question_order, question_type, question_text, options
       FROM questions
       ORDER BY RANDOM()`,
    );

    const sRes = await pool.query(
      `SELECT id, survey_order, section_type, question_text, options, is_required
       FROM survey_questions
       ORDER BY survey_order ASC`,
    );

    res.json({
      sessionId: sessionRes.rows[0].id,
      questions: qRes.rows,
      surveyQuestions: sRes.rows,
    });
  } catch (err) {
    console.error("Start exam error:", err);
    res.status(500).json({ error: "حدث خطأ في السيرفر أثناء بدء الاختبار." });
  }
});

// 2. تسليم الامتحان أو الإغلاق بسبب غش أو انتهاء وقت (بدون إظهار النتيجة الفورية للطالب)
app.post("/api/submit-exam", async (req, res) => {
  try {
    const {
      sessionId,
      studentEmail,
      quizAnswers,
      surveyAnswers,
      sessionStatus,
      statusReason,
    } = req.body;

    if (!sessionId || !studentEmail) {
      return res.status(400).json({ error: "بيانات الجلسة غير مكتملة." });
    }

    const qRes = await pool.query(
      "SELECT id, correct_answers FROM questions ORDER BY question_order ASC",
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

    const allowedStatuses = ["completed", "cheated", "timeout"];
    const finalStatus = allowedStatuses.includes(sessionStatus)
      ? sessionStatus
      : "completed";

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
        statusReason || "",
        score,
        totalQuestions,
        JSON.stringify(quizAnswers || {}),
        JSON.stringify(surveyAnswers || {}),
        sessionId,
        studentEmail.trim().toLowerCase(),
      ],
    );

    res.json({
      message:
        "تم حفظ إجاباتك بنجاح. ستظهر نتيجتك التفصيلية فور اعتمادها من المدرس.",
      sessionStatus: finalStatus,
    });
  } catch (err) {
    console.error("Submit exam error:", err);
    res.status(500).json({ error: "فشل حفظ البيانات في قاعدة البيانات." });
  }
});

// 3. صفحة نتيجة الطالب: الدخول بالبريد + كلمة المرور (تعمل فقط إذا وافق المدرس)
app.post("/api/student-result", async (req, res) => {
  try {
    const email = (req.body.studentEmail || "").trim().toLowerCase();
    const password = (req.body.studentPassword || "").trim();

    if (!email || !password) {
      return res
        .status(400)
        .json({ error: "يرجى إدخال البريد الإلكتروني وكلمة المرور." });
    }

    const sessionRes = await pool.query(
      `SELECT id, student_name, student_email, student_password, result_released,
              session_status, status_reason, score, total_questions, quiz_answers, started_at, finished_at
       FROM exam_sessions
       WHERE student_email = $1`,
      [email],
    );

    if (sessionRes.rows.length === 0) {
      return res
        .status(404)
        .json({ error: "لا يوجد امتحان مسجل بهذا البريد الإلكتروني." });
    }

    const student = sessionRes.rows[0];
    if (student.student_password !== password) {
      return res.status(401).json({ error: "كلمة المرور غير صحيحة." });
    }

    if (!student.result_released) {
      return res.status(403).json({
        error:
          "لم يتم إعلان النتيجة بعد من قبل المدرس. يرجى المحاولة لاحقا بعد اعتماد النتائج.",
      });
    }

    const qRes = await pool.query(
      `SELECT id, question_order, question_type, question_text, options, correct_answers
       FROM questions
       ORDER BY question_order ASC`,
    );

    res.json({
      student: {
        name: student.student_name,
        email: student.student_email,
        session_status: student.session_status,
        status_reason: student.status_reason,
        score: student.score,
        total_questions: student.total_questions,
        quiz_answers: student.quiz_answers || {},
      },
      questions: qRes.rows,
    });
  } catch (err) {
    console.error("Student result error:", err);
    res.status(500).json({ error: "حدث خطأ أثناء جلب النتيجة." });
  }
});

// 4. لوحة تحكم الأدمن الكاملة (الطلاب + الأسئلة + الاستبيان + الإحصائيات)
app.get("/api/admin/dashboard", async (req, res) => {
  if (!verifyAdmin(req, res)) return;

  try {
    const [sessionsRes, questionsRes, surveyRes] = await Promise.all([
      pool.query(
        `SELECT id, student_name, student_email, student_password, result_released,
                session_status, status_reason, score, total_questions,
                quiz_answers, survey_answers, started_at, finished_at
         FROM exam_sessions
         ORDER BY started_at DESC`,
      ),
      pool.query(
        `SELECT id, question_order, question_type, question_text, options, correct_answers
         FROM questions
         ORDER BY question_order ASC`,
      ),
      pool.query(
        `SELECT id, survey_order, section_type, question_text, options
         FROM survey_questions
         ORDER BY survey_order ASC`,
      ),
    ]);

    res.json({
      sessions: sessionsRes.rows,
      questions: questionsRes.rows,
      surveyQuestions: surveyRes.rows,
    });
  } catch (err) {
    console.error("Admin dashboard error:", err);
    res.status(500).json({ error: "فشل تحميل بيانات لوحة التحكم." });
  }
});

// 5. إظهار أو إخفاء النتيجة لطالب واحد أو لكل الطلاب
app.post("/api/admin/release-results", async (req, res) => {
  if (!verifyAdmin(req, res)) return;

  try {
    const { releaseAll, studentId, released } = req.body;
    const state = Boolean(released);

    if (releaseAll) {
      await pool.query("UPDATE exam_sessions SET result_released = $1", [
        state,
      ]);
      return res.json({
        ok: true,
        message: state
          ? "تم إظهار النتيجة لجميع الطلاب بنجاح."
          : "تم إخفاء النتيجة عن جميع الطلاب.",
      });
    }

    if (!studentId) {
      return res.status(400).json({ error: "يرجى تحديد الطالب." });
    }

    await pool.query(
      "UPDATE exam_sessions SET result_released = $1 WHERE id = $2",
      [state, studentId],
    );

    res.json({
      ok: true,
      message: state
        ? "تم إظهار النتيجة للطالب."
        : "تم إخفاء النتيجة عن الطالب.",
    });
  } catch (err) {
    console.error("Release results error:", err);
    res.status(500).json({ error: "تعذر تحديث حالة إظهار النتيجة." });
  }
});

// مسارات الصفحات
app.get("/results", (_req, res) => {
  res.sendFile(path.join(__dirname, "public", "results.html"));
});

app.get("/admin", (_req, res) => {
  res.sendFile(path.join(__dirname, "public", "admin.html"));
});

app.get(/.*/, (_req, res) => {
  res.sendFile(path.join(__dirname, "public", "index.html"));
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`Server running on port ${PORT}`);
});
