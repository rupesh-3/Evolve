/* ═══════════════════════════════════════════════════
   EVOLVE 1.0 — Express Server
   POST /api/register — Save registration to Google Sheets
   POST /api/send-ticket — Send PDF ticket via email
   ═══════════════════════════════════════════════════ */

require('dotenv').config();
const express = require('express');
const cors = require('cors');
const path = require('path');
const xssClean = require('xss-clean');
const { appendRegistration, getRow, getAllRows, updateProblemSelection, getConfirmedTeams } = require('./sheets');
const { sendTicketEmails, sendProblemReleaseEmails } = require('./email');

const app = express();
const PORT = process.env.PORT || 3000;

// ── Middleware & Security ──────────────────────────────
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');

// Add basic security headers
app.use(helmet());

// Rate Limiter for Registration to prevent spam
const registerLimiter = rateLimit({
    windowMs: 60 * 60 * 1000, // 1 hour window
    max: 10, // Increased limit for testing
    message: {
        success: false,
        message: 'Too many registrations from this IP, please try again after an hour.',
    },
    standardHeaders: true,
    legacyHeaders: false,
});

// CORS: restrict to known origins (comma-separated list in ALLOWED_ORIGINS or sensible defaults)
const allowedOriginsEnv = process.env.ALLOWED_ORIGINS;
const defaultOrigins = ['http://localhost:3000', 'http://localhost:5173', 'http://127.0.0.1:3000'];
const allowedOrigins = allowedOriginsEnv
    ? allowedOriginsEnv.split(',').map(o => o.trim()).filter(Boolean)
    : defaultOrigins;

app.use(cors({
    origin(origin, callback) {
        // Allow non-browser clients or same-origin requests with no origin header
        if (!origin) return callback(null, true);
        if (allowedOrigins.includes(origin)) return callback(null, true);
        return callback(new Error('Not allowed by CORS'), false);
    }
}));
app.use(express.json({ limit: '100kb' }));
app.use(xssClean());

// Helper to standardize error responses
function sendError(res, status, message, code) {
    return res.status(status).json({
        success: false,
        message,
        ...(code ? { code } : {})
    });
}

// Basic input sanitizers / validators
function safeText(value, maxLen = 100) {
    if (typeof value !== 'string') return '';
    return value.trim().slice(0, maxLen);
}

function isValidEmail(value) {
    if (typeof value !== 'string') return false;
    return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value.trim());
}

function isValidPhone(value) {
    if (typeof value !== 'string') return false;
    return /^[0-9]{10}$/.test(value.trim());
}

function isValidTxnId(value) {
    if (typeof value !== 'string') return false;
    return /^[A-Za-z0-9\-]{10,20}$/.test(value.trim());
}

// ── Serve static frontend files ──────────────────────
app.use(express.static(path.join(__dirname, '..')));

// ── API Routes ───────────────────────────────────────

/**
 * POST /api/register
 * Body: { teamName, college, participants: [{name, reg, phone, email}], transactionId }
 */
app.post('/api/register', registerLimiter, async (req, res) => {
    try {
        const { teamName, college, participants, transactionId } = req.body;

        // Validate required fields
        if (!teamName || !college || !transactionId) {
            return sendError(res, 400, 'Team name, college, and transaction ID are required.', 'MISSING_FIELDS');
        }

        if (!isValidTxnId(transactionId)) {
            return sendError(res, 400, 'Invalid transaction ID format.', 'INVALID_TRANSACTION_ID');
        }

        if (!participants || participants.length < 2) {
            return sendError(res, 400, 'At least 2 participants are required.', 'NOT_ENOUGH_PARTICIPANTS');
        }

        // Validate mandatory participants (first 2)
        for (let i = 0; i < 2; i++) {
            const p = participants[i];
            if (!p || !p.name || !p.reg || !p.phone || !p.email) {
                return sendError(
                    res,
                    400,
                    `Participant ${i + 1} must have all fields filled (name, register number, phone, email).`,
                    'PARTICIPANT_INCOMPLETE'
                );
            }

            // Server-side format checks
            if (!isValidPhone(p.phone)) {
                return sendError(res, 400, `Participant ${i + 1} has invalid phone number.`, 'INVALID_PHONE');
            }
            if (!isValidEmail(p.email)) {
                return sendError(res, 400, `Participant ${i + 1} has invalid email address.`, 'INVALID_EMAIL');
            }
        }

        const cleanTeamName = safeText(teamName, 80);
        const cleanCollege = safeText(college, 120);
        const cleanParticipants = participants.map(p => ({
            name: safeText(p.name, 80),
            reg: safeText(p.reg, 40),
            phone: safeText(p.phone, 20),
            email: safeText(p.email, 120),
        }));

        // Append to Google Sheets
        const result = await appendRegistration({
            teamName: cleanTeamName,
            college: cleanCollege,
            participants: cleanParticipants,
            transactionId: transactionId.trim(),
        });

        console.log(`✅ Team "${teamName}" registered (row ${result.rowIndex})`);

        res.json({
            success: true,
            message: 'Registration successful!',
            rowIndex: result.rowIndex,
        });
    } catch (error) {
        console.error('❌ Registration error:', error.message);
        
        // Pass known validation errors to the client
        const errorMessage = error.message.includes('already registered')
            ? error.message
            : 'Server error during registration. Please try again.';

        return sendError(res, 500, errorMessage, 'REGISTER_SERVER_ERROR');
    }
});

/**
 * POST /api/send-ticket
 * Body: { rowIndex } — the row number in the Google Sheet
 */
app.post('/api/send-ticket', async (req, res) => {
    try {
        const { rowIndex } = req.body;

        if (!rowIndex) {
            return sendError(res, 400, 'Row index is required.', 'MISSING_ROW_INDEX');
        }

        const data = await getRow(rowIndex);
        if (!data) {
            return sendError(res, 404, 'Registration not found.', 'REGISTRATION_NOT_FOUND');
        }

        await sendTicketEmails(data);

        console.log(`✉️  Ticket sent for team "${data.teamName}" (row ${rowIndex})`);

        res.json({
            success: true,
            message: `Ticket email sent to team "${data.teamName}"!`,
        });
    } catch (error) {
        console.error('❌ Email error:', error.message);
        return sendError(res, 500, 'Failed to send ticket email: ' + error.message, 'SEND_TICKET_ERROR');
    }
});

/**
 * GET /api/registrations
 * Returns all registered teams
 */
app.get('/api/registrations', async (req, res) => {
    try {
        const rows = await getAllRows();
        res.json({ success: true, data: rows });
    } catch (error) {
        console.error('❌ Fetch error:', error.message);
        return sendError(res, 500, 'Failed to fetch registrations.', 'FETCH_REGISTRATIONS_ERROR');
    }
});

/**
 * POST /api/select-problem
 * Body: { teamName, problemId }
 */
app.post('/api/select-problem', async (req, res) => {
    try {
        const { teamName, problemId } = req.body;

        if (!teamName || !problemId) {
            return sendError(res, 400, 'Team name and problem ID are required.', 'MISSING_FIELDS');
        }

        const result = await updateProblemSelection(safeText(teamName, 80), safeText(problemId, 20));

        if (!result.success) {
            return sendError(res, 400, result.message, 'PROBLEM_SELECTION_ERROR');
        }

        console.log(`🎯 Team "${teamName}" selected problem: ${problemId} (row ${result.rowIndex})`);

        res.json({
            success: true,
            message: `Problem ${problemId} selected for team "${teamName}"!`,
        });
    } catch (error) {
        console.error('❌ Problem selection error:', error.message);
        return sendError(res, 500, 'Failed to select problem statement.', 'PROBLEM_SELECTION_SERVER_ERROR');
    }
});

/**
 * POST /api/notify-problems-released
 * Admin endpoint — sends email to all confirmed participants
 */
app.post('/api/notify-problems-released', async (req, res) => {
    try {
        const adminSecret = req.headers['x-admin-secret'];
        if (!process.env.ADMIN_SECRET || adminSecret !== process.env.ADMIN_SECRET) {
            return sendError(res, 403, 'Forbidden. Admin access required.', 'FORBIDDEN');
        }

        const confirmed = await getConfirmedTeams();

        if (confirmed.length === 0) {
            return res.json({ success: true, message: 'No confirmed teams to notify.' });
        }

        const allEmails = [];
        confirmed.forEach(team => {
            team.participants.forEach(p => {
                if (p.email) allEmails.push(p.email);
            });
        });

        const unique = [...new Set(allEmails)];
        await sendProblemReleaseEmails(unique);

        console.log(`📧 Problem release notification sent to ${unique.length} participants`);

        res.json({
            success: true,
            message: `Notification sent to ${unique.length} participants from ${confirmed.length} teams.`,
        });
    } catch (error) {
        console.error('❌ Notification error:', error.message);
        return sendError(res, 500, 'Failed to send notifications: ' + error.message, 'NOTIFY_PROBLEMS_ERROR');
    }
});

// ── Catch-all: serve index.html for SPA routing ─────
app.get('*', (req, res) => {
    res.sendFile(path.join(__dirname, '..', 'index.html'));
});

// ── Automatic Email Polling ──────────────────────────
// Checks Google Sheets every 60 seconds for newly confirmed teams
setInterval(async () => {
    try {
        const rows = await getAllRows();
        const pending = rows.filter(r =>
            r.confirmed.toUpperCase() === 'TRUE' &&
            r.ticketEmailed.toUpperCase() !== 'TRUE'
        );

        for (const team of pending) {
            console.log(`⏳ Auto-sending ticket to newly confirmed team "${team.teamName}"...`);
            await sendTicketEmails(team);
            await require('./sheets').markTicketEmailed(team.rowIndex);
            console.log(`✅ Ticket sent to "${team.teamName}" & stored in column W.`);
        }
    } catch (err) {
        console.error('Polling error:', err.message);
    }
}, 60000);

// ── Start server ─────────────────────────────────────
app.listen(PORT, () => {
    console.log(`
  ╔══════════════════════════════════════════╗
  ║    EVOLVE 1.0 Server Running           ║
  ║    http://localhost:${PORT}               ║
  ╚══════════════════════════════════════════╝
  `);
});

module.exports = app;
