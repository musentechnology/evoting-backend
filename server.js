import express from "express";
import mysql from "mysql2/promise";
import cors from "cors";
import dotenv from "dotenv";
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import { jwtDecode } from "jwt-decode";
import nodemailer from "nodemailer";
import multer from "multer";
import fs from "fs";
import cron from "node-cron";
import rateLimit from "express-rate-limit";

dotenv.config();
const app = express();

// Trust proxy for rate limiting behind reverse proxy
app.set('trust proxy', 1);

// Server timeout configurations
app.use((req, res, next) => {
  // Set timeout for each request (5 minutes)
  req.setTimeout(300000);
  res.setTimeout(300000);
  next();
});

app.use(cors({
  origin: true, // Allow all origins
  credentials: true
}));
app.use(express.json({ limit: '10mb' })); // Increase payload limit for file uploads

// Performance monitoring middleware
app.use((req, res, next) => {
  const start = Date.now();
  res.on('finish', () => {
    const duration = Date.now() - start;
    if (duration > 1000) { // Log slow requests (> 1 second)
      console.log(`🐌 Slow request: ${req.method} ${req.url} - ${duration}ms`);
    }
  });
  next();
});

// Rate limiting - more reasonable limits
const limiter = rateLimit({
  windowMs: 20 * 60 * 1000, // 15 minutes
  max: 500, // limit each IP to 500 requests per windowMs (increased from 100)
  message: "Too many requests from this IP, please try again later.",
  standardHeaders: true,
  legacyHeaders: false,
});
app.use(limiter);

// Multer setup (store files in memory and save into DB as blob) - optimized
const storage = multer.memoryStorage();
const upload = multer({ 
  storage,
  limits: {
    fileSize: 5 * 1024 * 1024, // 5MB limit
    files: 1
  },
  fileFilter: (req, file, cb) => {
    // Only allow image files
    if (file.mimetype.startsWith('image/')) {
      cb(null, true);
    } else {
      cb(new Error('Only image files are allowed'), false);
    }
  }
});

// Database
// Create a temporary connection to ensure the database exists, then recreate pool with database selected
const tmp = await mysql.createPool({ host: "localhost", user: "root", password: "" });
await tmp.query("CREATE DATABASE IF NOT EXISTS evoting");
await tmp.end();

const db = await mysql.createPool({
  host: "localhost",
  user: "root",
  password: "",
  database: "evoting",
  connectionLimit: 20, // Increased from 10 to 20
  queueLimit: 0,
  connectTimeout: 60000
});

// Database health check function
async function checkDatabaseConnection() {
  try {
    const connection = await db.getConnection();
    await connection.ping();
    connection.release();
    return true;
  } catch (error) {
    console.error('Database connection failed:', error);
    return false;
  }
}

// Monitor database connections
setInterval(async () => {
  try {
    const [rows] = await db.query('SHOW PROCESSLIST');
    const activeConnections = rows.length;
    if (activeConnections > 8) { // Log if connections are high
      console.warn(`⚠️  High database connections: ${activeConnections}/10`);
    }
  } catch (error) {
    console.error('Failed to monitor connections:', error);
  }
}, 30000); // Check every 30 seconds

// Initialize database tables (run in background)
async function initializeDatabase() {
  try {
    console.log('Initializing database tables...');
    
    // Create otp_codes table if it doesn't exist
    await db.query(`
      CREATE TABLE IF NOT EXISTS otp_codes (
        id INT AUTO_INC]REMENT PRIMARY KEY,
        email VARCHAR(100) NOT NULL,
        otp VARCHAR(10) NOT NULL,
        expires_at TIMESTAMP NOT NULL,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        INDEX idx_email (email),
        INDEX idx_expires_at (expires_at)
      )
    `);

    // Create users table if it doesn't exist
    await db.query(`
      CREATE TABLE IF NOT EXISTS users (
        id INT AUTO_INCREMENT PRIMARY KEY,
        email VARCHAR(100) UNIQUE NOT NULL,
        username VARCHAR(50) UNIQUE NOT NULL,
        password VARCHAR(255) NOT NULL,
        role ENUM('user', 'admin') DEFAULT 'user',
        verified BOOLEAN DEFAULT FALSE,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
      )
    `);

    // Create election_config table if it doesn't exist
    await db.query(`
      CREATE TABLE IF NOT EXISTS election_config (
        id INT AUTO_INCREMENT PRIMARY KEY,
        is_active BOOLEAN DEFAULT FALSE,
        election_date DATETIME,
        notification_sent BOOLEAN DEFAULT FALSE,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
      )
    `);

    // Create elections table if it doesn't exist
    await db.query(`
      CREATE TABLE IF NOT EXISTS elections (
        id INT AUTO_INCREMENT PRIMARY KEY,
        name VARCHAR(255) NOT NULL,
        description TEXT,
        start_date DATETIME NOT NULL,
        end_date DATETIME NOT NULL,
        status ENUM('upcoming', 'active', 'completed') DEFAULT 'upcoming',
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
      )
    `);

    // Create positions table if it doesn't exist
    await db.query(`
      CREATE TABLE IF NOT EXISTS positions (
        id INT AUTO_INCREMENT PRIMARY KEY,
        name VARCHAR(255) NOT NULL,
        election_id INT NOT NULL,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (election_id) REFERENCES elections(id) ON DELETE CASCADE
      )
    `);

    // Create candidates table if it doesn't exist
    await db.query(`
      CREATE TABLE IF NOT EXISTS candidates (
        id INT AUTO_INCREMENT PRIMARY KEY,
        name VARCHAR(255) NOT NULL,
        position_id INT NOT NULL,
        party VARCHAR(255),
        symbol VARCHAR(255),
        photo LONGBLOB,
        photo_mime VARCHAR(100),
        program VARCHAR(255),
        \`year\` VARCHAR(50),
        slogan TEXT,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (position_id) REFERENCES positions(id) ON DELETE CASCADE
      )
    `);

    // Create votes table if it doesn't exist
    await db.query(`
      CREATE TABLE IF NOT EXISTS votes (
        id INT AUTO_INCREMENT PRIMARY KEY,
        user_id INT NOT NULL,
        position_id INT NOT NULL,
        candidate_id INT NOT NULL,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        UNIQUE KEY unique_vote (user_id, position_id),
        FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
        FOREIGN KEY (position_id) REFERENCES positions(id) ON DELETE CASCADE,
        FOREIGN KEY (candidate_id) REFERENCES candidates(id) ON DELETE CASCADE
      )
    `);

    // Create admin_logs table if it doesn't exist
    await db.query(`
      CREATE TABLE IF NOT EXISTS admin_logs (
        id INT AUTO_INCREMENT PRIMARY KEY,
        admin_id INT NOT NULL,
        action VARCHAR(255) NOT NULL,
        details TEXT,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (admin_id) REFERENCES users(id) ON DELETE CASCADE
      )
    `);

    console.log("✅ Database tables initialized successfully");
  } catch (error) {
    console.error("❌ Database initialization failed:", error);
  }
}

// Initialize database on startup
await initializeDatabase();

// Helpers
const EMAIL_REGEX = /^([a-z]{2}\d{3,8}@students\.cavendish\.co\.zm|[a-z]+@cavendish\.co\.zm)$/;

// /^[a-z]{2}\d{3,8}@students\.cavendish\.co\.zm$/;
const generateOTP = () => Math.floor(100000 + Math.random() * 900000).toString();

// Helper to log admin actions
const logAdminAction = async (adminId, action, details) => {
  try {
    await db.query("INSERT INTO admin_logs (admin_id, action, details) VALUES (?, ?, ?)", [adminId, action, details]);
  } catch (err) {
    console.error("Failed to log admin action:", err);
  }
};

// Email
const transporter = nodemailer.createTransport({
  service: "gmail",
  auth: { user: process.env.EMAIL, pass: process.env.EMAIL_PASS },
});

// Middleware
const authMiddleware = (req, res, next) => {
  const token = req.headers.authorization?.split(" ")[1];
  if (!token) return res.status(401).json({ message: "Unauthorized" });
  try {
    req.user = jwt.verify(token, process.env.JWT_SECRET);
    next();
  } catch {
    res.status(403).json({ message: "Invalid token" });
  }
};

const adminOnly = (req, res, next) => {
  if (req.user.role !== "admin") return res.status(403).json({ message: "Admins only" });
  next();
};

// Function to send election notification emails

 // Function to send election notification emails
const sendElectionNotifications = async () => {
  try {
    // Get current active or upcoming elections from the elections table
    const [elections] = await db.query(`
      SELECT id, name, description, start_date, end_date, status 
      FROM elections 
      WHERE status IN ('active', 'upcoming')
      ORDER BY start_date ASC
      LIMIT 1
    `);
    
    if (!elections.length) {
      throw new Error('No active or upcoming elections found in the system');
    }

    const election = elections[0];
    const electionDate = new Date(election.start_date);
    const endDate = new Date(election.end_date);
    
    const formattedDate = electionDate.toLocaleDateString('en-US', {
      weekday: 'long',
      year: 'numeric',
      month: 'long',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit'
    });

    const formattedEndDate = endDate.toLocaleDateString('en-US', {
      weekday: 'long',
      year: 'numeric',
      month: 'long',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit'
    });

    const electionStatus = election.status === 'active' ? 'Active Now' : 'Upcoming';

    // Get ALL users (both regular users and admins)
    const [users] = await db.query(
      "SELECT id, email, username, role FROM users WHERE email IS NOT NULL"
    );
    
    if (!users.length) {
      throw new Error('No users found in the system');
    }

    let successCount = 0;
    let failCount = 0;
    const failedEmails = [];

    // Send emails to all users
    for (const user of users) {
      const isAdmin = user.role === 'admin';
      
      const mailOptions = {
        from: `"Cavendish E-Voting System" <${process.env.EMAIL}>`,
        to: user.email,
        subject: isAdmin 
          ? `🔔 Admin Notice: Election Notifications Sent - ${election.name}` 
          : `🗳️ ${election.name} - Cast Your Vote Today!`,
        html: isAdmin 
          ? getAdminEmailTemplate(election.name, formattedDate, formattedEndDate, electionStatus, user.username) 
          : getVoterEmailTemplate(election.name, election.description, formattedDate, formattedEndDate, electionStatus, user.username),
        text: isAdmin 
          ? getAdminEmailText(election.name, formattedDate, formattedEndDate, electionStatus, user.username)
          : getVoterEmailText(election.name, election.description, formattedDate, formattedEndDate, electionStatus, user.username)
      };

      try {
        await transporter.sendMail(mailOptions);
        console.log(`✅ Election notification sent to ${user.email} (${user.role})`);
        successCount++;
      } catch (err) {
        console.error(`❌ Failed to send email to ${user.email}:`, err.message);
        failCount++;
        failedEmails.push(user.email);
      }
    }

    // Update election_config to mark notification as sent
    await db.query(`
      INSERT INTO election_config (id, notification_sent, election_date, updated_at) 
      VALUES (1, TRUE, ?, NOW())
      ON DUPLICATE KEY UPDATE 
        notification_sent = TRUE,
        election_date = ?,
        updated_at = NOW()
    `, [election.start_date, election.start_date]);

    console.log(`📧 Email Summary: ${successCount} sent, ${failCount} failed out of ${users.length} total`);
    
    return { 
      success: true,
      count: successCount, 
      failed: failCount, 
      total: users.length,
      electionName: election.name,
      electionDate: formattedDate,
      electionStatus: electionStatus,
      failedEmails: failedEmails
    };
    
  } catch (err) {
    console.error("Error in sendElectionNotifications:", err);
    throw err;
  }
};

// Email template for voters
const getVoterEmailTemplate = (electionName, description, startDate, endDate, status, userName) => `
  <div style="font-family: 'Segoe UI', Tahoma, Geneva, Verdana, sans-serif; max-width: 600px; margin: 0 auto; padding: 20px;">
    <div style="background: linear-gradient(135deg, #667eea 0%, #764ba2 100%); padding: 30px; border-radius: 10px; text-align: center; margin-bottom: 20px;">
      <h1 style="color: white; margin: 0; font-size: 28px;">🗳️ ${electionName}</h1>
      <p style="color: #e8eaf6; margin: 10px 0 0 0;">Cavendish University E-Voting System</p>
    </div>
    
    <div style="background: white; padding: 30px; border-radius: 10px; box-shadow: 0 2px 10px rgba(0,0,0,0.1);">
      ${userName ? `<p style="color: #666; font-size: 16px;">Hello ${userName},</p>` : ''}
      
      <h2 style="color: #333; margin-top: 0;">Your Vote Matters! 🎯</h2>
      <p style="color: #666; line-height: 1.6;">
        ${description || 'The elections are now ' + status.toLowerCase() + '! This is your opportunity to vote for the leaders who will represent your voice in the student union.'}
      </p>
      
      <div style="background: #f0f4ff; border-left: 4px solid #667eea; padding: 15px; margin: 20px 0;">
        <h3 style="margin-top: 0; color: #667eea;">📅 Election Schedule</h3>
        <p style="margin: 5px 0; font-size: 14px; color: #333;"><strong>Starts:</strong> ${startDate}</p>
        <p style="margin: 5px 0; font-size: 14px; color: #333;"><strong>Ends:</strong> ${endDate}</p>
        <p style="margin: 10px 0 5px 0; font-size: 16px; color: #667eea; font-weight: bold;">Status: ${status}</p>
      </div>

      <div style="background: #f0f4ff; border-left: 4px solid #667eea; padding: 15px; margin: 20px 0;">
        <h3 style="margin-top: 0; color: #667eea;">How to Vote:</h3>
        <ul style="margin: 10px 0; padding-left: 20px; color: #666;">
          <li>Vote for President, Vice President, Secretary, and Treasurer</li>
          <li>Your vote is anonymous and secure</li>
          <li>You can only vote once per position</li>
          <li>Take your time and make informed decisions</li>
        </ul>
      </div>
      
      <p style="text-align: center; margin: 25px 0;">
        <a href="${process.env.FRONTEND_URL || 'http://localhost:5173'}/dashboard" style="background: #667eea; color: white; padding: 12px 30px; text-decoration: none; border-radius: 5px; font-weight: bold; display: inline-block;">
          Go Vote Now →
        </a>
      </p>
      
      <div style="background: #fff3cd; border: 1px solid #ffeaa7; border-radius: 5px; padding: 15px; margin: 20px 0;">
        <p style="margin: 0; color: #856404; font-size: 14px;">
          <strong>⏰ Important:</strong> Make sure to vote before the election closes on ${endDate}. Don't miss this opportunity!
        </p>
      </div>
      
      <p style="color: #666; font-size: 14px; text-align: center; margin-top: 20px;">
        Questions? Contact support@cavendish.co.zm
      </p>
    </div>
    
    <div style="text-align: center; margin-top: 20px; color: #999; font-size: 12px;">
      <p>© ${new Date().getFullYear()} Cavendish University. All rights reserved.</p>
    </div>
  </div>
`;

// Email template for admins
const getAdminEmailTemplate = (electionName, startDate, endDate, status, userName) => `
  <div style="font-family: 'Segoe UI', Tahoma, Geneva, Verdana, sans-serif; max-width: 600px; margin: 0 auto; padding: 20px;">
    <div style="background: linear-gradient(135deg, #f093fb 0%, #f5576c 100%); padding: 30px; border-radius: 10px; text-align: center; margin-bottom: 20px;">
      <h1 style="color: white; margin: 0; font-size: 28px;">🔔 Admin Notification</h1>
      <p style="color: #ffe8ec; margin: 10px 0 0 0;">Election Notifications Sent Successfully</p>
    </div>
    
    <div style="background: white; padding: 30px; border-radius: 10px; box-shadow: 0 2px 10px rgba(0,0,0,0.1);">
      ${userName ? `<p style="color: #666; font-size: 16px;">Hello Admin ${userName},</p>` : ''}
      
      <h2 style="color: #333; margin-top: 0;">Election Notifications Sent 📧</h2>
      <p style="color: #666; line-height: 1.6;">
        This is to confirm that election notification emails have been sent to all registered users in the system for <strong>${electionName}</strong>.
      </p>
      
      <div style="background: #fff3f3; border-left: 4px solid #f5576c; padding: 15px; margin: 20px 0;">
        <h3 style="margin-top: 0; color: #f5576c;">📅 Election Details</h3>
        <p style="margin: 5px 0; font-size: 16px; color: #333;"><strong>Name:</strong> ${electionName}</p>
        <p style="margin: 5px 0; font-size: 14px; color: #333;"><strong>Starts:</strong> ${startDate}</p>
        <p style="margin: 5px 0; font-size: 14px; color: #333;"><strong>Ends:</strong> ${endDate}</p>
        <p style="margin: 10px 0 5px 0; font-size: 16px; color: #f5576c; font-weight: bold;">Status: ${status}</p>
      </div>

      <div style="background: #f0f4ff; border-left: 4px solid #667eea; padding: 15px; margin: 20px 0;">
        <h3 style="margin-top: 0; color: #667eea;">📊 Admin Responsibilities:</h3>
        <ul style="margin: 10px 0; padding-left: 20px; color: #666;">
          <li>Monitor voting turnout in the admin dashboard</li>
          <li>Check for any technical issues reported by users</li>
          <li>Ensure all candidates are properly listed</li>
          <li>Be available for voter support queries</li>
          <li>Review election results after voting closes</li>
        </ul>
      </div>
      
      <p style="text-align: center; margin: 25px 0;">
        <a href="${process.env.FRONTEND_URL || 'http://localhost:5173'}/admin/dashboard" style="background: #f5576c; color: white; padding: 12px 30px; text-decoration: none; border-radius: 5px; font-weight: bold; display: inline-block;">
          Go to Admin Dashboard →
        </a>
      </p>
      
      <p style="color: #666; font-size: 14px; text-align: center; margin-top: 20px;">
        Admin Support: admin@cavendish.co.zm
      </p>
    </div>
    
    <div style="text-align: center; margin-top: 20px; color: #999; font-size: 12px;">
      <p>© ${new Date().getFullYear()} Cavendish University. All rights reserved.</p>
    </div>
  </div>
`;

// Plain text version for voters
const getVoterEmailText = (electionName, description, startDate, endDate, status, userName) => `
${userName ? `Hello ${userName},\n\n` : ''}${electionName}

${description || 'Elections Are Now Open - Cast Your Vote Today!'}

Your Vote Matters! 🎯

Election Schedule:
Starts: ${startDate}
Ends: ${endDate}
Status: ${status}

How to Vote:
- Vote for President, Vice President, Secretary, and Treasurer
- Your vote is anonymous and secure
- You can only vote once per position
- Take your time and make informed decisions

Go Vote Now: ${process.env.FRONTEND_URL || 'http://localhost:5173'}/dashboard

Important: Make sure to vote before the election closes on ${endDate}.

Questions? Contact support@cavendish.co.zm

© ${new Date().getFullYear()} Cavendish University. All rights reserved.
`;

// Plain text version for admins
const getAdminEmailText = (electionName, startDate, endDate, status, userName) => `
${userName ? `Hello Admin ${userName},\n\n` : ''}Admin Notification: Election Notifications Sent Successfully

This is to confirm that election notification emails have been sent to all registered users in the system for ${electionName}.

Election Details:
Name: ${electionName}
Starts: ${startDate}
Ends: ${endDate}
Status: ${status}

Admin Responsibilities:
- Monitor voting turnout in the admin dashboard
- Check for any technical issues reported by users
- Ensure all candidates are properly listed
- Be available for voter support queries
- Review election results after voting closes

Go to Admin Dashboard: ${process.env.FRONTEND_URL || 'http://localhost:5173'}/admin/dashboard

Admin Support: admin@cavendish.co.zm

© ${new Date().getFullYear()} Cavendish University. All rights reserved.
`;

// Handle unhandled promise rejections
process.on('unhandledRejection', (reason, promise) => {
  console.error('Unhandled Rejection at:', promise, 'reason:', reason);
  // Don't exit the process, just log the error
});

process.on('uncaughtException', (error) => {
  console.error('Uncaught Exception:', error);
  // Don't exit the process, just log the error
});

// Cron job - runs every 5 minutes to check election status (optimized)
cron.schedule("*/5 * * * *", async () => {
  try {
    const now = new Date();

    // Get all elections
    const [elections] = await db.query(`
      SELECT id, name, start_date, end_date, status
      FROM elections
      WHERE status IN ('upcoming', 'active')
    `);

    let statusChanged = false;

    for (const election of elections) {
      const startDate = new Date(election.start_date);
      const endDate = new Date(election.end_date);

      if (now >= startDate && now < endDate) {
        // Election should be active
        if (election.status !== 'active') {
          await db.query('UPDATE elections SET status = ? WHERE id = ?', ['active', election.id]);
          console.log(`✅ Election "${election.name}" automatically started`);
          statusChanged = true;
        }
      } else if (now >= endDate) {
        // Election should be completed
        if (election.status !== 'completed') {
          await db.query('UPDATE elections SET status = ? WHERE id = ?', ['completed', election.id]);
          console.log(`🏁 Election "${election.name}" automatically ended`);
          statusChanged = true;
        }
      }
    }

    // Only send notifications if status actually changed
    if (statusChanged) {
      try {
        await sendElectionNotifications();
      } catch (err) {
        console.error("❌ Error sending election notifications:", err.message);
      }
    }

  } catch (err) {
    console.error("❌ Error in election check cron job:", err.message);
  }
});

// Routes
app.get("/", (req, res) => res.send("E-Voting API running"));

app.get("/api/auth/verify", authMiddleware, (req, res) => {
  res.json({ valid: true, user: { id: req.user.id, email: req.user.email, username: req.user.username, role: req.user.role } });
});

// Check if email exists
app.get("/api/auth/check-email", async (req, res) => {
  const { email } = req.query;
  if (!email) return res.status(400).json({ message: "Email required" });

  const [existingUser] = await db.query("SELECT id FROM users WHERE email = ?", [email]);
  res.json({ exists: existingUser.length > 0 });
});

// Forgot password - send OTP (only if email exists)
app.post('/api/auth/forgot-password', async (req, res) => {
  const { email } = req.body;
  if (!email) return res.status(400).json({ message: 'Email required' });
  const [users] = await db.query('SELECT id FROM users WHERE email = ?', [email]);
  if (!users.length) return res.status(400).json({ message: 'Email not registered' });

  // remove existing reset otps for that email
  await db.query('DELETE FROM otp_codes WHERE email = ?', [email]);
  const otp = generateOTP();
  const expiresAt = new Date(Date.now() + 5 * 60 * 1000);
  await db.query('INSERT INTO otp_codes (email, otp, expires_at) VALUES (?,?,?)', [email, otp, expiresAt]);

  const mailOptions = {
    from: `"Cavendish E-Voting System" <${process.env.EMAIL}>`,
    to: email,
    subject: 'Password reset code',
    html: `<p>Your password reset code is <strong>${otp}</strong>. It expires in 5 minutes.</p>`,
    text: `Your password reset code is ${otp}. It expires in 5 minutes.`
  };

  try {
    await transporter.sendMail(mailOptions);
    res.json({ message: 'Reset OTP sent' });
  } catch (err) {
    await db.query('DELETE FROM otp_codes WHERE email = ?', [email]);
    console.error('Failed to send reset email', err);
    res.status(500).json({ message: 'Failed to send reset email' });
  }
});

// Verify reset OTP and return temporary reset token
app.post('/api/auth/verify-reset-otp', async (req, res) => {
  const { email, otp } = req.body;
  if (!email || !otp) return res.status(400).json({ message: 'Email and OTP required' });
  const [rows] = await db.query('SELECT * FROM otp_codes WHERE email = ? AND otp = ? AND expires_at > NOW()', [email, otp]);
  if (!rows.length) return res.status(400).json({ message: 'Invalid or expired OTP' });
  await db.query('DELETE FROM otp_codes WHERE email = ?', [email]);
  const tempToken = jwt.sign({ email, purpose: 'reset' }, process.env.JWT_SECRET, { expiresIn: '15m' });
  res.json({ tempToken });
});

// Reset password using temporary token
app.post('/api/auth/reset-password', async (req, res) => {
  const { token, password } = req.body;
  if (!token || !password) return res.status(400).json({ message: 'Token and new password required' });
  try {
    const payload = jwt.verify(token, process.env.JWT_SECRET);
    if (payload.purpose !== 'reset') return res.status(400).json({ message: 'Invalid token' });
    const hashed = await bcrypt.hash(password, 10);
    await db.query('UPDATE users SET password = ? WHERE email = ?', [hashed, payload.email]);
    res.json({ message: 'Password reset successful' });
  } catch (err) {
    console.error(err);
    res.status(400).json({ message: 'Invalid or expired token' });
  }
});

// Register email → send OTP
app.post("/api/auth/register-email", async (req, res) => {
  const { email } = req.body;
  if (!EMAIL_REGEX.test(email)) return res.status(400).json({ message: "Invalid email format. Use: 2 letters + 6 digits (e.g., AB123456@students.cavendish.co.zm)" });

  const [existingUser] = await db.query("SELECT id FROM users WHERE email = ?", [email]);
  if (existingUser.length) return res.status(400).json({ message: "Email already registered. Please login instead." });

  // Check for recent OTP requests (rate limiting)
  const [recentOtp] = await db.query(
    "SELECT id FROM otp_codes WHERE email = ? AND created_at > DATE_SUB(NOW(), INTERVAL 1 MINUTE)",
    [email]
  );
  if (recentOtp.length) return res.status(429).json({ message: "Please wait 1 minute before requesting another OTP" });

  await db.query("DELETE FROM otp_codes WHERE email = ?", [email]);
  const otp = generateOTP();
  const expiresAt = new Date(Date.now() + 5 * 60 * 1000);
  await db.query("INSERT INTO otp_codes (email, otp, expires_at) VALUES (?,?,?)", [email, otp, expiresAt]);

  // Enhanced email template
  const mailOptions = {
    from: `"Cavendish E-Voting System" <${process.env.EMAIL}>`,
    to: email,
    subject: "Your Cavendish E-Voting Verification Code",
    html: `
      <div style="font-family: 'Segoe UI', Tahoma, Geneva, Verdana, sans-serif; max-width: 600px; margin: 0 auto; padding: 20px; background-color: #f8f9fa;">
        <div style="background: linear-gradient(135deg, #667eea 0%, #764ba2 100%); padding: 30px; border-radius: 10px; text-align: center; margin-bottom: 20px;">
          <h1 style="color: white; margin: 0; font-size: 28px;">Cavendish University</h1>
          <p style="color: #e8eaf6; margin: 5px 0 0 0; font-size: 16px;">E-Voting System</p>
        </div>
        
        <div style="background: white; padding: 30px; border-radius: 10px; box-shadow: 0 2px 10px rgba(0,0,0,0.1);">
          <h2 style="color: #333; margin-top: 0; text-align: center;">Email Verification</h2>
          <p style="color: #666; line-height: 1.6; text-align: center;">
            To complete your registration, please use the verification code below:
          </p>
          
          <div style="background: #f8f9fa; border: 2px solid #667eea; border-radius: 8px; padding: 20px; margin: 20px 0; text-align: center;">
            <span style="font-size: 32px; font-weight: bold; color: #667eea; letter-spacing: 8px; font-family: 'Courier New', monospace;">${otp}</span>
          </div>
          
          <div style="background: #fff3cd; border: 1px solid #ffeaa7; border-radius: 5px; padding: 15px; margin: 20px 0;">
            <p style="margin: 0; color: #856404; font-size: 14px;">
              <strong>⚠️ Security Notice:</strong> This code will expire in <strong>5 minutes</strong>. 
              Do not share this code with anyone. If you didn't request this verification, please ignore this email.
            </p>
          </div>
          
          <p style="color: #666; font-size: 14px; text-align: center; margin-top: 20px;">
            Having trouble? Contact our support team at support@cavendish.co.zm
          </p>
        </div>
        
        <div style="text-align: center; margin-top: 20px; color: #999; font-size: 12px;">
          <p>© ${new Date().getFullYear()} Cavendish University. All rights reserved.</p>
        </div>
      </div>
    `,
    text: `
Cavendish University E-Voting System

Email Verification Code: ${otp}

This code will expire in 5 minutes.

Security Notice: Do not share this code with anyone. 
If you didn't request this verification, please ignore this email.

© ${new Date().getFullYear()} Cavendish University. All rights reserved.
    `
  };

  try {
    await transporter.sendMail(mailOptions);
    res.json({ message: "OTP sent successfully. Check your email." });
  } catch (emailError) {
    console.error("Email sending failed:", emailError);
    // Clean up the OTP if email fails
    await db.query("DELETE FROM otp_codes WHERE email = ?", [email]);
    res.status(500).json({ message: "Failed to send email. Please try again." });
  }
});

// Google login for registration
app.post("/api/auth/google-login", async (req, res) => {
  const { credential } = req.body;
  if (!credential) return res.status(400).json({ message: "Credential required" });

  try {
    const decoded = jwtDecode(credential);
    const email = decoded.email;

    if (!EMAIL_REGEX.test(email)) return res.status(400).json({ message: "Invalid email format. Use: 2 letters + 6 digits (e.g., AB123456@students.cavendish.co.zm)" });

    const [existing] = await db.query("SELECT id FROM users WHERE email = ?", [email]);
    if (existing.length) return res.status(400).json({ message: "Email already registered. Please login instead." });

    const tempToken = jwt.sign({ email, purpose: "signup" }, process.env.JWT_SECRET, { expiresIn: "15m" });
    res.json({ tempToken, email });
  } catch (err) {
    console.error("Google login error:", err);
    res.status(400).json({ message: "Invalid Google credential" });
  }
});

// Verify OTP
app.post("/api/auth/verify-otp", async (req, res) => {
  const { email, otp } = req.body;

  if (!email || !otp) {
    return res.status(400).json({ message: "Email and OTP are required" });
  }

  if (!EMAIL_REGEX.test(email)) {
    return res.status(400).json({ message: "Invalid email format" });
  }

  if (otp.length !== 6 || !/^\d{6}$/.test(otp)) {
    return res.status(400).json({ message: "OTP must be exactly 6 digits" });
  }

  const [otpRow] = await db.query(
    "SELECT * FROM otp_codes WHERE email = ? AND otp = ? AND expires_at > NOW()",
    [email, otp]
  );

  if (!otpRow.length) {
    // Check if OTP exists but expired
    const [expiredOtp] = await db.query(
      "SELECT * FROM otp_codes WHERE email = ? AND otp = ?",
      [email, otp]
    );

    if (expiredOtp.length) {
      await db.query("DELETE FROM otp_codes WHERE email = ?", [email]);
      return res.status(400).json({ message: "OTP has expired. Please request a new one." });
    } else {
      return res.status(400).json({ message: "Invalid OTP. Please check and try again." });
    }
  }

  // Check if user already exists (double verification)
  const [existingUser] = await db.query("SELECT id FROM users WHERE email = ?", [email]);
  if (existingUser.length) {
    await db.query("DELETE FROM otp_codes WHERE email = ?", [email]);
    return res.status(400).json({ message: "This email is already registered. Please login instead." });
  }

  await db.query("DELETE FROM otp_codes WHERE email = ?", [email]);

  // Create a temporary token for account creation
  const tempToken = jwt.sign({ email, purpose: "signup" }, process.env.JWT_SECRET, { expiresIn: "15m" });

  res.json({
    message: "OTP verified successfully! Please create your account.",
    tempToken
  });
});

// Create account
app.post("/api/auth/create-account", async (req, res) => {
  const { email, username, password } = req.body;
  const hashedPassword = await bcrypt.hash(password, 10);
  await db.query(
    "INSERT INTO users (email, username, password, role, verified) VALUES (?,?,?,?,true)",
    [email, username, hashedPassword, "user"]
  );
  res.json({ message: "Account created successfully" });
});

// Login
app.post("/api/auth/login", async (req, res) => {
  const { username, password } = req.body;
  const [users] = await db.query("SELECT * FROM users WHERE username = ?", [username]);
  if (!users.length) return res.status(400).json({ message: "Invalid credentials" });
  const user = users[0];
  const isMatch = await bcrypt.compare(password, user.password);
  if (!isMatch) return res.status(400).json({ message: "Invalid credentials" });

  const token = jwt.sign({ id: user.id, role: user.role, username: user.username, email: user.email }, process.env.JWT_SECRET, { expiresIn: "1d" });
  res.json({ token, role: user.role });
});

// Get election status
app.get("/api/elections/status", async (req, res) => {
  try {
    const [[{ active_count }]] = await db.query(`
      SELECT COUNT(*) as active_count 
      FROM elections 
      WHERE status = 'active'
    `);
    res.json({ is_active: active_count > 0 });
  } catch (err) {
    console.error(err);
    res.json({ is_active: false });
  }
});

// Get positions + candidates for active elections
app.get("/api/vote/positions", authMiddleware, async (req, res) => {
  const [positions] = await db.query(`
    SELECT p.*, e.name as election_name
    FROM positions p
    JOIN elections e ON p.election_id = e.id
    WHERE e.status = 'active'
  `);
  for (const pos of positions) {
    const [candidates] = await db.query("SELECT * FROM candidates WHERE position_id = ?", [pos.id]);
    pos.candidates = candidates.map((c) => {
      let photo_url = null;
      if (c.photo) {
        if (c.photo_mime) {
          photo_url = `data:${c.photo_mime};base64,${c.photo.toString('base64')}`;
        } else if (typeof c.photo === 'string') {
          photo_url = `${req.protocol}://${req.get('host')}/uploads/${c.photo}`;
        } else if (Buffer.isBuffer(c.photo)) {
          const maybeText = c.photo.toString('utf8');
          if (/^[\w\-. ]{1,255}$/.test(maybeText)) {
            photo_url = `${req.protocol}://${req.get('host')}/uploads/${maybeText}`;
          } else {
            photo_url = `data:image/*;base64,${c.photo.toString('base64')}`;
          }
        }
      }
      return { ...c, photo_url };
    });
  }
  res.json(positions);
});

// Vote
app.post("/api/vote", authMiddleware, async (req, res) => {
  console.log("Vote request received");
  console.log("Request body:", req.body);
  console.log("User ID:", req.user?.id);
  
  const { votes, position_id, candidate_id } = req.body;
  let votesToSubmit = [];

  if (votes && Array.isArray(votes)) {
    votesToSubmit = votes;
    console.log("Using votes array:", votesToSubmit);
  } else if (position_id && candidate_id) {
    votesToSubmit = [{ position_id, candidate_id }];
    console.log("Using single vote:", votesToSubmit);
  } else {
    console.log("Invalid vote data - no valid format found");
    return res.status(400).json({ message: "Invalid vote data" });
  }

  try {
    for (const vote of votesToSubmit) {
      console.log("Inserting vote:", vote);
      await db.query("INSERT INTO votes (user_id, position_id, candidate_id) VALUES (?,?,?)", [
        req.user.id,
        vote.position_id,
        vote.candidate_id,
      ]);
    }
    console.log("Votes submitted successfully");
    res.json({ message: "Votes submitted successfully" });
  } catch (err) {
    console.error("Database error:", err);
    res.status(400).json({ message: "Failed to submit votes. You may have already voted for some positions." });
  }
});

// Check if user has voted for a specific position
app.get("/api/vote/check/:positionId", authMiddleware, async (req, res) => {
  const positionId = req.params.positionId;
  try {
    const [voted] = await db.query("SELECT id FROM votes WHERE user_id = ? AND position_id = ?", [req.user.id, positionId]);
    res.json({ hasVoted: voted.length > 0 });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: "Error checking vote status" });
  }
});

// User dashboard
app.get("/api/user/dashboard", authMiddleware, async (req, res) => {
  const [user] = await db.query("SELECT username, email FROM users WHERE id = ?", [req.user.id]);
  if (!user.length) return res.status(404).json({ message: "User not found" });

  // Get active elections
  const [activeElections] = await db.query(`
    SELECT id, name, description, start_date, end_date, status
    FROM elections 
    WHERE status = 'active'
    ORDER BY start_date ASC
  `);

  // Get upcoming elections
  const [upcomingElections] = await db.query(`
    SELECT id, name, description, start_date, end_date, status
    FROM elections 
    WHERE status = 'upcoming'
    ORDER BY start_date ASC
  `);

  // Get positions for active elections
  let positions = [];
  if (activeElections.length > 0) {
    const [pos] = await db.query(`
      SELECT p.id, p.name, p.election_id, e.name as election_name
      FROM positions p
      JOIN elections e ON p.election_id = e.id
      WHERE e.status = 'active'
    `);
    positions = pos;
    
    // Check voting status for each position
    for (const pos of positions) {
      const [voted] = await db.query("SELECT id FROM votes WHERE user_id = ? AND position_id = ?", [req.user.id, pos.id]);
      pos.hasVoted = voted.length > 0;
    }
  }

  res.json({ 
    user: user[0], 
    activeElections, 
    upcomingElections, 
    positions,
    is_active: activeElections.length > 0
  });
});

// Admin: results
app.get("/api/admin/results", authMiddleware, adminOnly, async (req, res) => {
  const [results] = await db.query(`
    SELECT p.name AS position, c.name AS candidate, COUNT(v.id) AS votes
    FROM votes v
    JOIN candidates c ON v.candidate_id = c.id
    JOIN positions p ON v.position_id = p.id
    GROUP BY v.candidate_id
    ORDER BY p.name
  `);
  res.json(results);
});

// Public results for authenticated users
app.get('/api/results', authMiddleware, async (req, res) => {
  const [results] = await db.query(`
    SELECT p.name AS position, c.name AS candidate, COUNT(v.id) AS votes
    FROM votes v
    JOIN candidates c ON v.candidate_id = c.id
    JOIN positions p ON v.position_id = p.id
    GROUP BY v.candidate_id
    ORDER BY p.name
  `);
  res.json(results);
});

// Admin: Get all users
app.get('/api/admin/users', authMiddleware, adminOnly, async (req, res) => {
  try {
    const [users] = await db.query(`
      SELECT id, email, username, role, verified, created_at
      FROM users
      ORDER BY created_at DESC
    `);
    res.json(users);
  } catch (err) {
    console.error('Failed to fetch users:', err);
    res.status(500).json({ message: 'Failed to fetch users' });
  }
});

// Admin: Update user role
app.put('/api/admin/users/:id/role', authMiddleware, adminOnly, async (req, res) => {
  const { id } = req.params;
  const { role } = req.body;
  if (!['user', 'admin'].includes(role)) {
    return res.status(400).json({ message: 'Invalid role' });
  }
  try {
    await db.query('UPDATE users SET role = ? WHERE id = ?', [role, id]);
    await logAdminAction(req.user.id, 'update_user_role', `Changed user ${id} role to ${role}`);
    res.json({ message: 'User role updated successfully' });
  } catch (err) {
    console.error('Failed to update user role:', err);
    res.status(500).json({ message: 'Failed to update user role' });
  }
});

// Admin stats: total registered users (role = 'user', 'admin) and number of users who have voted at least once
app.get('/api/admin/stats', authMiddleware, adminOnly, async (req, res) => {
  try {
    const [[{ total_users }]] = await db.query(`
  SELECT COUNT(*) AS total_users
  FROM users
  WHERE role IN ('user', 'admin')
`);
    const [[{ voters }]] = await db.query("SELECT COUNT(DISTINCT user_id) AS voters FROM votes");
    const percentage = total_users > 0 ? Math.round((voters / total_users) * 100) : 0;
    res.json({ total_users, voters, percentage });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Failed to get stats' });
  }
});


// Admin: send election notifications

app.post(
  "/api/admin/elections/send-notifications",
  authMiddleware,
  adminOnly,
  async (req, res) => {
    try {
      await sendElectionNotifications();

      await logAdminAction(
        req.user.id,
        "Sent Election Notifications",
        "Emails sent instantly to all voters"
      );

      res.json({ message: "Election notifications sent successfully" });
    } catch (err) {
      console.error(err);
      res.status(500).json({
        message: "Failed to send election notifications",
      });
    }
  }
);


// Authenticated users can also get basic stats (read-only)
app.get('/api/stats', authMiddleware, async (req, res) => {
  try {
    const [[{ total_users }]] = await db.query(`
  SELECT COUNT(*) AS total_users
  FROM users
  WHERE role IN ('user', 'admin')
`);
    const [[{ voters }]] = await db.query("SELECT COUNT(DISTINCT user_id) AS voters FROM votes");
    const percentage = total_users > 0 ? Math.round((voters / total_users) * 100) : 0;
    res.json({ total_users, voters, percentage });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Failed to get stats' });
  }
});

// Admin: get positions with candidates
app.get("/api/admin/positions", authMiddleware, adminOnly, async (req, res) => {
  const [positions] = await db.query(`
    SELECT p.*, e.name as election_name, e.status as election_status
    FROM positions p
    LEFT JOIN elections e ON p.election_id = e.id
    ORDER BY e.created_at DESC, p.name ASC
  `);
  for (const pos of positions) {
    const [candidates] = await db.query("SELECT * FROM candidates WHERE position_id = ?", [pos.id]);
    pos.candidates = candidates.map((c) => {
      let photo_url = null;
      if (c.photo) {
        if (c.photo_mime) {
          photo_url = `data:${c.photo_mime};base64,${c.photo.toString('base64')}`;
        } else if (typeof c.photo === 'string') {
          photo_url = `${req.protocol}://${req.get('host')}/uploads/${c.photo}`;
        } else if (Buffer.isBuffer(c.photo)) {
          const maybeText = c.photo.toString('utf8');
          if (/^[\w\-. ]{1,255}$/.test(maybeText)) {
            photo_url = `${req.protocol}://${req.get('host')}/uploads/${maybeText}`;
          } else {
            photo_url = `data:image/*;base64,${c.photo.toString('base64')}`;
          }
        }
      }
      return { ...c, photo_url };
    });
  }
  res.json(positions);
});

// Admin: add position
app.post("/api/admin/positions", authMiddleware, adminOnly, async (req, res) => {
  const { name, election_id } = req.body;
  if (!name || !election_id) return res.status(400).json({ message: "Name and election_id required" });
  await db.query("INSERT INTO positions (name, election_id) VALUES (?, ?)", [name, election_id]);

  await logAdminAction(req.user.id, 'Added Position', `Position "${name}" added`);

  res.json({ message: "Position added" });
});

// Admin: add candidate
app.post("/api/admin/candidates", authMiddleware, adminOnly, upload.single('photo'), async (req, res) => {
  const { name, position_id, party, program, year, slogan, symbol } = req.body;
  if (!name || !position_id) return res.status(400).json({ message: "Name and position_id required" });
  const photo = req.file ? req.file.buffer : null;
  const photo_mime = req.file ? req.file.mimetype : null;
  await db.query(
    "INSERT INTO candidates (name, position_id, party, symbol, photo, photo_mime, program, `year`, slogan) VALUES (?,?,?,?,?,?,?,?,?)",
    [name, position_id, party || null, symbol || null, photo, photo_mime, program || null, year || null, slogan || null]
  );

  await logAdminAction(req.user.id, 'Added Candidate', `Candidate "${name}" added`);

  res.json({ message: "Candidate added" });
});

// Admin: get candidates list
app.get('/api/admin/candidates', authMiddleware, adminOnly, async (req, res) => {
  const [candidates] = await db.query('SELECT * FROM candidates');
  // add photo_url (support blob or filename)
  const enriched = candidates.map(c => {
    let photo_url = null;
    if (c.photo) {
      if (c.photo_mime) {
        photo_url = `data:${c.photo_mime};base64,${c.photo.toString('base64')}`;
      } else if (typeof c.photo === 'string') {
        photo_url = `${req.protocol}://${req.get('host')}/uploads/${c.photo}`;
      } else if (Buffer.isBuffer(c.photo)) {
        const maybeText = c.photo.toString('utf8');
        if (/^[\w\-. ]{1,255}$/.test(maybeText)) {
          photo_url = `${req.protocol}://${req.get('host')}/uploads/${maybeText}`;
        } else {
          photo_url = `data:image/*;base64,${c.photo.toString('base64')}`;
        }
      }
    }
    return { ...c, photo_url };
  });
  res.json(enriched);
});

// Admin: delete candidate
app.delete('/api/admin/candidates/:id', authMiddleware, adminOnly, async (req, res) => {
  const id = req.params.id;
  const [cand] = await db.query('SELECT name FROM candidates WHERE id = ?', [id]);
  if (!cand.length) return res.status(404).json({ message: 'Candidate not found' });

  const [rows] = await db.query('SELECT photo FROM candidates WHERE id = ?', [id]);
  if (rows.length) {
    const photo = rows[0].photo;
    if (photo && typeof photo === 'string') {
      const p = `${UPLOAD_DIR}/${photo}`;
      try { if (fs.existsSync(p)) fs.unlinkSync(p); } catch(e) { console.error(e); }
    }
  }
  await db.query('DELETE FROM candidates WHERE id = ?', [id]);

  await logAdminAction(req.user.id, 'Deleted Candidate', `Candidate "${cand[0].name}" deleted`);

  res.json({ message: 'Candidate deleted' });
});

// Admin: update candidate
app.put('/api/admin/candidates/:id', authMiddleware, adminOnly, upload.single('photo'), async (req, res) => {
  const id = req.params.id;
  const { name, position_id, party, program, year, slogan, symbol } = req.body;
  try {
    // get existing photo
    const [rows] = await db.query('SELECT photo FROM candidates WHERE id = ?', [id]);
    if (!rows.length) return res.status(404).json({ message: 'Candidate not found' });
    let photo = rows[0].photo;
    let photo_mime = rows[0].photo_mime;
    if (req.file) {
      // if old photo was a filename, remove file
      if (photo && typeof photo === 'string') {
        const p = `${UPLOAD_DIR}/${photo}`;
        try { if (fs.existsSync(p)) fs.unlinkSync(p); } catch(e){ console.error(e); }
      }
      photo = req.file.buffer;
      photo_mime = req.file.mimetype;
    }

    await db.query(
      'UPDATE candidates SET name=?, position_id=?, party=?, symbol=?, photo=?, photo_mime=?, program=?, `year`=?, slogan=? WHERE id=?',
      [name || null, position_id || null, party || null, symbol || null, photo || null, photo_mime || null, program || null, year || null, slogan || null, id]
    );

    res.json({ message: 'Candidate updated' });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Failed to update candidate' });
  }
});

// Admin: delete position
app.delete('/api/admin/positions/:id', authMiddleware, adminOnly, async (req, res) => {
  const id = req.params.id;
  const [pos] = await db.query('SELECT name FROM positions WHERE id = ?', [id]);
  if (!pos.length) return res.status(404).json({ message: 'Position not found' });

  await db.query('DELETE FROM positions WHERE id = ?', [id]);

  await logAdminAction(req.user.id, 'Deleted Position', `Position "${pos[0].name}" deleted`);

  res.json({ message: 'Position deleted' });
});

// Admin: start/stop election
app.post('/api/admin/elections/start', authMiddleware, adminOnly, async (req, res) => {
  try {
    // Check if there are already active elections
    const [[{ active_count }]] = await db.query(`
      SELECT COUNT(*) as active_count 
      FROM elections 
      WHERE status = 'active'
    `);
    if (active_count > 0) {
      return res.status(400).json({ message: 'There are already running elections. End them first before starting new ones.' });
    }

    // Start all upcoming elections manually
    const [result] = await db.query(`
      UPDATE elections 
      SET status = 'active' 
      WHERE status = 'upcoming'
    `);

    if (result.affectedRows === 0) {
      return res.status(400).json({ message: 'No upcoming elections to start.' });
    }

    await logAdminAction(req.user.id, 'Started Elections', `Manually started ${result.affectedRows} elections`);

    res.json({ message: 'Elections started', affected: result.affectedRows });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Failed to start elections' });
  }
});

app.post('/api/admin/elections/end', authMiddleware, adminOnly, async (req, res) => {
  try {
    // End all active elections manually
    const [result] = await db.query(`
      UPDATE elections 
      SET status = 'completed' 
      WHERE status = 'active'
    `);

    await logAdminAction(req.user.id, 'Ended Elections', `Manually ended ${result.affectedRows} elections`);

    res.json({ message: 'Elections ended', affected: result.affectedRows });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Failed to end elections' });
  }
});

// Get election status for admin
app.get('/api/admin/elections/status', authMiddleware, adminOnly, async (req, res) => {
  try {
    // Check if any election is currently active
    const [[{ active_count }]] = await db.query(`
      SELECT COUNT(*) as active_count 
      FROM elections 
      WHERE status = 'active'
    `);
    
    const [[config]] = await db.query(`
      SELECT election_date
      FROM election_config
      WHERE id = 1
      UNION ALL
      SELECT NULL as election_date
      WHERE NOT EXISTS (SELECT 1 FROM election_config WHERE id = 1)
      LIMIT 1
    `);
    
    res.json({ 
      is_active: active_count > 0, 
      election_date: config?.election_date 
    });
  } catch (err) {
    console.error(err);
    res.json({ is_active: false, election_date: null });
  }
});

// Send emails immediately to all users about upcoming election (admin only)
app.post(
  "/api/admin/elections/send-notifications",
  authMiddleware,
  adminOnly,
  async (req, res) => {
    try {
      // Send emails immediately - function handles everything
      const result = await sendElectionNotifications();

      await logAdminAction(req.user.id, 'Sent Election Notifications', `Sent to ${result.count} users for election: ${result.electionName}`);

      res.json({
        message: "Election notifications sent successfully",
        ...result
      });
    } catch (err) {
      console.error("Error sending notifications:", err);
      res.status(500).json({ 
        message: err.message || "Failed to send election notifications" 
      });
    }
  }
);


// Admin: Manage Elections
app.get('/api/admin/elections', authMiddleware, adminOnly, async (req, res) => {
  try {
    const [elections] = await db.query(`
      SELECT id, name, description, start_date, end_date, status, created_at
      FROM elections
      ORDER BY created_at DESC
    `);
    res.json(elections);
  } catch (err) {
    console.error('Error fetching elections:', err);
    res.status(500).json({ message: 'Failed to fetch elections' });
  }
});

app.post('/api/admin/elections', authMiddleware, adminOnly, async (req, res) => {
  const { name, description, start_date, end_date } = req.body;
  if (!name || !start_date || !end_date) {
    return res.status(400).json({ message: 'Name, start date, and end date are required' });
  }

  try {
    const [result] = await db.query(`
      INSERT INTO elections (name, description, start_date, end_date, status)
      VALUES (?, ?, ?, ?, 'upcoming')
    `, [name, description || '', start_date, end_date]);

    await logAdminAction(req.user.id, 'Created Election', `Election "${name}" created`);

    res.json({ 
      message: 'Election created successfully', 
      election_id: result.insertId 
    });
  } catch (err) {
    console.error('Error creating election:', err);
    res.status(500).json({ message: 'Failed to create election' });
  }
});

app.delete('/api/admin/elections/:id', authMiddleware, adminOnly, async (req, res) => {
  const electionId = req.params.id;
  try {
    const [election] = await db.query('SELECT name FROM elections WHERE id = ?', [electionId]);
    if (!election.length) return res.status(404).json({ message: 'Election not found' });

    await db.query('DELETE FROM elections WHERE id = ?', [electionId]);

    await logAdminAction(req.user.id, 'Deleted Election', `Election "${election[0].name}" deleted`);

    res.json({ message: 'Election deleted successfully' });
  } catch (err) {
    console.error('Error deleting election:', err);
    res.status(500).json({ message: 'Failed to delete election' });
  }
});

app.put('/api/admin/elections/:id/status', authMiddleware, adminOnly, async (req, res) => {
  const electionId = req.params.id;
  const { status } = req.body;
  
  if (!['upcoming', 'active', 'completed'].includes(status)) {
    return res.status(400).json({ message: 'Invalid status' });
  }

  try {
    await db.query('UPDATE elections SET status = ? WHERE id = ?', [status, electionId]);

    await logAdminAction(req.user.id, 'Updated Election Status', `Election status updated to ${status}`);

    res.json({ message: `Election status updated to ${status}` });
  } catch (err) {
    console.error('Error updating election status:', err);
    res.status(500).json({ message: 'Failed to update election status' });
  }
});

// Admin: get recent admin logs
app.get("/api/admin/logs", authMiddleware, adminOnly, async (req, res) => {
  // Cleanup old logs (older than 5 days)
  await db.query("DELETE FROM admin_logs WHERE created_at < DATE_SUB(NOW(), INTERVAL 5 DAY)");
  // Keep only latest 20
  await db.query("DELETE FROM admin_logs WHERE id NOT IN (SELECT id FROM (SELECT id FROM admin_logs ORDER BY created_at DESC LIMIT 20) AS temp)");
  const [logs] = await db.query("SELECT al.*, u.username FROM admin_logs al JOIN users u ON al.admin_id = u.id ORDER BY al.created_at DESC LIMIT 20");
  res.json(logs);
});

// Health check endpoint
app.get('/api/health', async (req, res) => {
  try {
    // Test database connection
    await db.query('SELECT 1');
    res.json({
      status: 'healthy',
      timestamp: new Date().toISOString(),
      uptime: process.uptime(),
      database: 'connected'
    });
  } catch (err) {
    console.error('Health check failed:', err);
    res.status(500).json({
      status: 'unhealthy',
      timestamp: new Date().toISOString(),
      error: 'Database connection failed'
    });
  }
});

// Start server
const PORT = process.env.PORT || 5000;
const server = app.listen(PORT, async () => {
  console.log(`🚀 Server running on http://localhost:${PORT}`);
  console.log(`📊 Health check available at http://localhost:${PORT}/api/health`);
  
  // Initialize database in background
  initializeDatabase().then(() => {
    console.log('✅ Database initialized successfully');
  }).catch((error) => {
    console.error('❌ Database initialization failed:', error);
  });
});

// Graceful shutdown
process.on('SIGTERM', () => {
  console.log('SIGTERM received, shutting down gracefully');
  server.close(() => {
    console.log('Process terminated');
    process.exit(0);
  });
});

process.on('SIGINT', () => {
  console.log('SIGINT received, shutting down gracefully');
  server.close(() => {
    console.log('Process terminated');
    process.exit(0);
  });
});
