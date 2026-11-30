import express from "express";
import nodemailer from "nodemailer";
import {
  db,
  saveDb,
  supabaseClient,
  isSandboxActive,
  activeSupabaseUrl,
  activeSupabaseKey,
  cleanErrorMessage,
  reconfigureSupabase,
  activePostgresConnectionString,
  reconfigurePostgres,
} from "../database/db.js";
import { aiClient } from "./ai.js";
import pg from "pg";

export const apiRouter = express.Router();

// Helper to retrieve live SMTP configuration
function getSmtpConfig() {
  const host = process.env.SMTP_HOST || db.config?.smtp?.host || "smtp.gmail.com";
  const port = parseInt(process.env.SMTP_PORT || db.config?.smtp?.port || "465", 10);
  const user = process.env.SMTP_USER || db.config?.smtp?.user || "";
  const pass = process.env.SMTP_PASS || db.config?.smtp?.pass || "";
  const from = process.env.SMTP_FROM || db.config?.smtp?.from || (user ? `"SwiftRescue System" <${user}>` : "");
  
  return {
    host,
    port,
    user,
    pass,
    from,
    isConfigured: !!(user && pass)
  };
}

// Helper to send real emails via SMTP
async function sendRealEmail({ to, subject, html, text }) {
  const { host, port, user, pass, from, isConfigured } = getSmtpConfig();

  if (!isConfigured) {
    console.log(`[MAILER NOT CONFIGURED] Real email to ${to} was not sent. Subject: ${subject}`);
    return false;
  }

  try {
    const transporter = nodemailer.createTransport({
      host,
      port,
      secure: port === 465,
      auth: {
        user,
        pass,
      },
      tls: {
        rejectUnauthorized: false
      }
    });

    const info = await transporter.sendMail({
      from: from || `"SwiftRescue System" <${user}>`,
      to,
      subject,
      text,
      html,
    });

    console.log(`✅ Real email sent successfully to ${to}. Message ID: ${info.messageId}`);
    return true;
  } catch (error) {
    console.error(`❌ Failed to send SMTP email to ${to}:`, error.message);
    throw error;
  }
}

// 1. Auth Endpoint: Register
apiRouter.post("/auth/signup", async (req, res) => {
  const { name, email, password } = req.body;
  if (!name || !email || !password) {
    res.status(400).json({ error: "Missing required fields" });
    return;
  }

  // Check locally first
  const existingUser = db.users.find(
    (u) => u.email.toLowerCase() === email.toLowerCase()
  );
  if (existingUser) {
    res.status(400).json({ error: "User already exists with this email address." });
    return;
  }

  // Check Supabase if configured and not sandbox
  if (supabaseClient && !isSandboxActive) {
    try {
      const { data, error } = await supabaseClient
        .from("swiftrescue_users")
        .select("*")
        .eq("email", email.toLowerCase())
        .limit(1);
      
      if (!error && data && data.length > 0) {
        // High fidelity auto-sync: Save existing Supabase user locally
        const existingSupUser = data[0];
        if (!db.users.some(u => u.email.toLowerCase() === existingSupUser.email.toLowerCase())) {
          db.users.push({
            id: existingSupUser.id,
            name: existingSupUser.name,
            email: existingSupUser.email.toLowerCase(),
            passwordHash: existingSupUser.password_hash,
            isVerified: true
          });
          saveDb();
        }
        res.status(400).json({ error: "User already exists with this email address." });
        return;
      }
    } catch (e) {
      console.warn("Supabase SignUp unique check error bypassed:", cleanErrorMessage(e?.message));
    }
  }

  const smtp = getSmtpConfig();
  const verificationToken = `vtok_${Date.now()}_${Math.random().toString(36).substr(2, 5)}`;
  const newUser = {
    id: `usr_${Date.now()}_${Math.random().toString(36).substr(2, 5)}`,
    name,
    email: email.toLowerCase(),
    passwordHash: password, // Simple plain text or basic hash for simulator
    isVerified: false, // Must be verified before logging in
    verificationToken,
  };

  db.users.push(newUser);
  saveDb();

  // Supabase Sync if configured
  if (supabaseClient) {
    try {
      const { error } = await supabaseClient
        .from("swiftrescue_users")
        .upsert({
          id: newUser.id,
          name: newUser.name,
          email: newUser.email.toLowerCase(),
          password_hash: newUser.passwordHash
        });
      if (error) {
        console.warn("Supabase SignUp sync failed (ensure tables exist in Supabase):", cleanErrorMessage(error.message));
      } else {
        console.log("✅ Successfully synced new signup to Supabase.");
      }
    } catch (e) {
      console.error("Supabase SignUp error failed silently:", cleanErrorMessage(e.message));
    }
  }

  const appUrl = (process.env.APP_URL || `${req.protocol}://${req.get("host")}`).replace(/\/$/, "");
  const verifyUrl = `${appUrl}/api/auth/verify-email?token=${newUser.verificationToken}`;

  let emailSent = false;
  let smtpError = null;

  if (smtp.isConfigured) {
    try {
      await sendRealEmail({
        to: newUser.email,
        subject: "Verify your operator registration on SwiftRescue",
        text: `Hi ${newUser.name}, thank you for registering with SwiftRescue Smart Dispatch. To complete your activation, please click the link below to verify your email address:\n\n${verifyUrl}\n\nThank you!\nSwiftRescue Team`,
        html: `
          <div style="font-family: 'Segoe UI', Arial, sans-serif; max-width: 600px; margin: auto; padding: 30px; border: 1px solid rgba(255,255,255,0.1); border-radius: 16px; background-color: #090d16; color: #f1f5f9; box-shadow: 0 10px 30px rgba(0,0,0,0.5);">
            <h2 style="color: #ef4444; text-align: center; font-size: 24px; margin-bottom: 20px;">SwiftRescue Operator Network</h2>
            <p style="font-size: 15px; line-height: 1.5; color: #cbd5e1;">Hi <strong>${newUser.name}</strong>,</p>
            <p style="font-size: 15px; line-height: 1.5; color: #cbd5e1;">Thank you for registering on SwiftRescue Smart Dispatch. To activate your credentials and begin operations, please click the secure link below to verify your email address:</p>
            <div style="text-align: center; margin: 35px 0;">
              <a href="${verifyUrl}" style="background-color: #ef4444; color: #ffffff; padding: 14px 28px; text-decoration: none; font-weight: bold; border-radius: 8px; font-size: 14px; display: inline-block; box-shadow: 0 4px 12px rgba(239,68,68,0.3);">Confirm Operator Registration</a>
            </div>
            <p style="font-size: 12px; color: #64748b; margin-top: 25px;">If the button doesn't respond, copy and paste this verification code URL into your browser address bar:</p>
            <p style="font-size: 12px; font-family: monospace; background: #020617; padding: 12px; border-radius: 8px; word-break: break-all; color: #60a5fa; margin: 5px 0 20px 0;">${verifyUrl}</p>
            <hr style="border: 0; border-top: 1px solid #1e293b; margin: 25px 0;">
            <p style="font-size: 11px; color: #475569; text-align: center;">This is an automated SMTP transaction response. Please do not reply directly.</p>
          </div>
        `
      });
      emailSent = true;
    } catch (err) {
      smtpError = err.message;
      console.error(`[SMTP ERROR]: Failed to send verification email:`, err);
    }
  }

  res.json({
    user: {
      id: newUser.id,
      email: newUser.email,
      name: newUser.name,
      isVerified: newUser.isVerified,
    },
    verificationToken: newUser.verificationToken,
    token: `token_${newUser.id}_${Date.now()}`,
    emailSent,
    smtpNotConfigured: !smtp.isConfigured,
    smtpError,
    message: smtp.isConfigured
      ? (emailSent ? "Registration successful. A verification link has been sent to your Gmail inbox." : `Registration completed, but SMTP failed to send validation link: ${smtpError}`)
      : "Registration successful! However, SMTP was not configured. Please see the Email SMTP Delivery panel below to configure your credentials so a real email can be dispatched.",
  });
});

// 1.5. Verification Endpoint
apiRouter.get("/auth/verify-email", async (req, res) => {
  const { token } = req.query;
  if (!token) {
    return res.status(400).send("Verification token is missing.");
  }

  const user = db.users.find((u) => u.verificationToken === token);
  if (!user) {
    return res.send(`
      <!DOCTYPE html>
      <html>
      <head>
        <title>Verification Failed | SwiftRescue</title>
        <script src="https://cdn.tailwindcss.com"></script>
        <link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700&display=swap" rel="stylesheet">
        <style>
          body {
            font-family: 'Inter', sans-serif;
          }
        </style>
      </head>
      <body class="bg-[#090d16] text-slate-100 min-h-screen flex items-center justify-center p-4 relative" style="background-image: linear-gradient(135deg, rgba(0, 0, 0, 0.45) 0%, rgba(0, 0, 0, 0.85) 100%), url('/src/assets/images/swiftrescue_ambulance_bg_1780149461946.png'); background-size: cover; background-position: center;">
        <div class="absolute inset-0 bg-red-600/5 rounded-full blur-[140px] pointer-events-none"></div>
        <div class="w-full max-w-sm bg-slate-950/40 border border-white/10 backdrop-blur-3xl text-slate-100 rounded-3xl p-8 shadow-[0_24px_60px_-15px_rgba(0,0,0,0.8)] space-y-6 text-center relative overflow-hidden">
          <div class="absolute top-0 left-1/2 -translate-x-1/2 w-48 h-48 bg-red-600/10 rounded-full blur-3xl pointer-events-none animate-pulse" />
          <div class="relative w-16 h-16 bg-red-950/50 border border-red-900/40 rounded-full flex items-center justify-center mx-auto mb-2 text-red-500 text-3xl font-bold">
            ✕
          </div>
          <h2 class="relative text-xl font-bold tracking-tight">Verification Link Expired</h2>
          <p class="relative text-xs text-slate-400 leading-relaxed">
            This confirmation token is expired, invalid, or has already been used. Please log in or generate a new registration link.
          </p>
          <div class="relative pt-4">
            <a href="/" class="inline-block w-full bg-red-600 hover:bg-red-500 text-white text-xs font-semibold py-3 px-4 rounded-xl transition-colors shadow-lg shadow-red-600/10">
              Return to Login Portal
            </a>
          </div>
        </div>
      </body>
      </html>
    `);
  }

  // Confirm verification
  user.isVerified = true;
  delete user.verificationToken;
  saveDb();

  return res.send(`
    <!DOCTYPE html>
    <html>
    <head>
      <title>Email Verified Successfully | SwiftRescue</title>
      <script src="https://cdn.tailwindcss.com"></script>
      <link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700&display=swap" rel="stylesheet">
      <style>
        body {
          font-family: 'Inter', sans-serif;
        }
      </style>
    </head>
    <body class="bg-[#090d16] text-slate-100 min-h-screen flex items-center justify-center p-4 relative" style="background-image: linear-gradient(135deg, rgba(0, 0, 0, 0.45) 0%, rgba(0, 0, 0, 0.85) 100%), url('/src/assets/images/swiftrescue_ambulance_bg_1780149461946.png'); background-size: cover; background-position: center;">
      <!-- Glowing background elements matching ambulance vibe -->
      <div class="absolute top-1/4 left-1/4 w-80 h-80 bg-emerald-600/10 rounded-full blur-[120px] pointer-events-none"></div>
      <div class="absolute bottom-1/4 right-1/4 w-80 h-80 bg-red-600/10 rounded-full blur-[120px] pointer-events-none"></div>
      
      <div class="w-full max-w-sm bg-slate-950/40 border border-white/10 backdrop-blur-3xl text-slate-100 rounded-3xl p-8 shadow-[0_24px_60px_-15px_rgba(0,0,0,0.8)] space-y-6 text-center relative overflow-hidden">
        <div class="absolute top-0 left-1/2 -translate-x-1/2 w-48 h-48 bg-red-600/5 rounded-full blur-3xl pointer-events-none animate-pulse" />
        
        <!-- Pulse effect checkmark wrapper -->
        <div class="relative w-16 h-16 flex items-center justify-center mx-auto mb-2">
          <div class="absolute inset-0 bg-emerald-500/20 rounded-full animate-ping"></div>
          <div class="relative w-16 h-16 bg-emerald-950/60 border border-emerald-500/40 rounded-full flex items-center justify-center text-emerald-400 text-3xl font-bold">
            ✓
          </div>
        </div>
        
        <div class="space-y-2 relative">
          <h2 class="text-2xl font-bold tracking-tight text-emerald-400">Email Verified!</h2>
          <p class="text-xs text-slate-400 leading-relaxed font-mono">
            Thank you, <span class="text-slate-100 font-semibold font-sans">${user.name}</span>.<br>
            Your email <span class="text-slate-100 font-semibold font-sans">${user.email}</span> has been confirmed.
          </p>
        </div>
        
        <p class="relative text-xs text-slate-400 leading-relaxed">
          Your operator account is now activated. You can proceed to log in with your credentials on the homepage.
        </p>
        
        <div class="relative pt-4">
          <a href="/" class="inline-block w-full bg-red-600 hover:bg-red-500 text-white text-xs font-semibold py-3 px-4 rounded-xl transition-colors shadow-lg shadow-red-600/10">
            Proceed to Login Portal
          </a>
        </div>
      </div>
    </body>
    </html>
  `);
});

// 2. Auth Endpoint: Login
apiRouter.post("/auth/login", async (req, res) => {
  const { email, password } = req.body;
  if (!email || !password) {
    res.status(400).json({ error: "Email and password are required." });
    return;
  }

  // If Supabase is connected, check credentials there first
  if (supabaseClient) {
    try {
      const { data, error } = await supabaseClient
        .from("swiftrescue_users")
        .select("*")
        .eq("email", email.toLowerCase())
        .limit(1);

      if (error) {
        console.warn("Supabase Auth query failed (ensure tables exist in Supabase):", cleanErrorMessage(error?.message || error));
      } else if (data && data.length > 0) {
        const sUsr = data[0];
        if (sUsr.password_hash === password) {
          // Self-heal/Cache to local DB as well so they are in sync
          const localUsr = db.users.find((u) => u.email.toLowerCase() === sUsr.email.toLowerCase());
          if (!localUsr) {
            db.users.push({
              id: sUsr.id,
              name: sUsr.name,
              email: sUsr.email.toLowerCase(),
              passwordHash: sUsr.password_hash,
              isVerified: true
            });
            saveDb();
          } else if (localUsr.isVerified === false) {
            const smtp = getSmtpConfig();
            if (!smtp.isConfigured) {
              res.status(403).json({
                error: "Your email address is not verified yet. Since SMTP is currently unconfigured, please configure your Gmail App Password credentials below and click 'Resend' to receive a link in your real inbox.",
                isVerified: false,
                verificationToken: localUsr.verificationToken,
                email: localUsr.email,
                smtpNotConfigured: true
              });
              return;
            }

            const appUrl = (process.env.APP_URL || `${req.protocol}://${req.get("host")}`).replace(/\/$/, "");
            const verifyUrl = `${appUrl}/api/auth/verify-email?token=${localUsr.verificationToken}`;
            try {
              await sendRealEmail({
                to: localUsr.email,
                subject: "Verify your operator registration on SwiftRescue",
                text: `Hi ${localUsr.name || "Operator"}, please verify your email address here:\n\n${verifyUrl}`,
                html: `
                  <div style="font-family: 'Segoe UI', Arial, sans-serif; max-width: 600px; margin: auto; padding: 30px; border: 1px solid rgba(255,255,255,0.1); border-radius: 16px; background-color: #090d16; color: #f1f5f9; box-shadow: 0 10px 30px rgba(0,0,0,0.5);">
                    <h2 style="color: #ef4444; text-align: center; font-size: 24px; margin-bottom: 20px;">SwiftRescue Operator Network</h2>
                    <p style="font-size: 15px; line-height: 1.5; color: #cbd5e1;">Hi <strong>${localUsr.name || "Operator"}</strong>,</p>
                    <p style="font-size: 15px; line-height: 1.5; color: #cbd5e1;">A login was attempted, but this operator account's email has not been confirmed yet. Please verify your email by clicking below:</p>
                    <div style="text-align: center; margin: 35px 0;">
                      <a href="${verifyUrl}" style="background-color: #ef4444; color: #ffffff; padding: 14px 28px; text-decoration: none; font-weight: bold; border-radius: 8px; font-size: 14px; display: inline-block;">Confirm Operator Registration</a>
                    </div>
                    <hr style="border: 0; border-top: 1px solid #1e293b; margin: 25px 0;">
                    <p style="font-size: 11px; color: #475569; text-align: center;">SwiftRescue Emergency Systems</p>
                  </div>
                `
              });
              res.status(403).json({
                error: "Your email address is not verified yet. A fresh verification link has been sent to your registered Gmail address.",
                isVerified: false,
                verificationToken: localUsr.verificationToken,
                email: localUsr.email
              });
            } catch (err) {
              res.status(403).json({
                error: `Your email address is not verified yet. Standard SMTP dispatch failed: ${err.message}. Check your configuration settings in the panel below.`,
                isVerified: false,
                verificationToken: localUsr.verificationToken,
                email: localUsr.email,
                smtpError: err.message
              });
            }
            return;
          }

          res.json({
            user: {
              id: sUsr.id,
              email: sUsr.email,
              name: sUsr.name,
              isVerified: true
            },
            token: `token_${sUsr.id}_${Date.now()}`,
            message: "Logged in successfully matching secure Supabase credentials.",
          });
          return;
        } else {
          // Wrong password on Supabase
          res.status(401).json({ error: "Invalid email or password credentials." });
          return;
        }
      }
    } catch (e) {
      console.warn("Supabase Auth sign-in failed, checking native fallback file system:", cleanErrorMessage(e.message));
    }
  }

  // Fallback check in local memory database
  const user = db.users.find(
    (u) =>
      u.email.toLowerCase() === email.toLowerCase() &&
      u.passwordHash === password
  );

  if (!user) {
    res.status(401).json({ error: "Invalid email or password credentials." });
    return;
  }

  if (user.isVerified === false) {
    const smtp = getSmtpConfig();
    if (!smtp.isConfigured) {
      res.status(403).json({
        error: "Your email address is not verified yet. Since SMTP is currently unconfigured, please configure your Gmail App Password credentials below and click 'Resend' to receive a link in your real inbox.",
        isVerified: false,
        verificationToken: user.verificationToken,
        email: user.email,
        smtpNotConfigured: true
      });
      return;
    }

    const appUrl = (process.env.APP_URL || `${req.protocol}://${req.get("host")}`).replace(/\/$/, "");
    const verifyUrl = `${appUrl}/api/auth/verify-email?token=${user.verificationToken}`;
    try {
      await sendRealEmail({
        to: user.email,
        subject: "Verify your operator registration on SwiftRescue",
        text: `Hi ${user.name || "Operator"}, please verify your email address here:\n\n${verifyUrl}`,
        html: `
          <div style="font-family: 'Segoe UI', Arial, sans-serif; max-width: 600px; margin: auto; padding: 30px; border: 1px solid rgba(255,255,255,0.1); border-radius: 16px; background-color: #090d16; color: #f1f5f9; box-shadow: 0 10px 30px rgba(0,0,0,0.5);">
            <h2 style="color: #ef4444; text-align: center; font-size: 24px; margin-bottom: 20px;">SwiftRescue Operator Network</h2>
            <p style="font-size: 15px; line-height: 1.5; color: #cbd5e1;">Hi <strong>${user.name || "Operator"}</strong>,</p>
            <p style="font-size: 15px; line-height: 1.5; color: #cbd5e1;">A login was attempted, but this operator account's email has not been confirmed yet. Please verify your email by clicking below:</p>
            <div style="text-align: center; margin: 35px 0;">
              <a href="${verifyUrl}" style="background-color: #ef4444; color: #ffffff; padding: 14px 28px; text-decoration: none; font-weight: bold; border-radius: 8px; font-size: 14px; display: inline-block;">Confirm Operator Registration</a>
            </div>
            <hr style="border: 0; border-top: 1px solid #1e293b; margin: 25px 0;">
            <p style="font-size: 11px; color: #475569; text-align: center;">SwiftRescue Emergency Systems</p>
          </div>
        `
      });
      res.status(403).json({
        error: "Your email address is not verified yet. A fresh verification link has been sent to your registered Gmail address.",
        isVerified: false,
        verificationToken: user.verificationToken,
        email: user.email
      });
    } catch (err) {
      res.status(403).json({
        error: `Your email address is not verified yet. SMTP transmission failed: ${err.message}. Please check your SMTP credentials in the configuration panel below.`,
        isVerified: false,
        verificationToken: user.verificationToken,
        email: user.email,
        smtpError: err.message
      });
    }
    return;
  }

  res.json({
    user: {
      id: user.id,
      email: user.email,
      name: user.name,
      isVerified: user.isVerified,
    },
    token: `token_${user.id}_${Date.now()}`,
    message: "Logged in successfully to SwiftRescue System.",
  });
});

// 1.8. Get current SMTP Status
apiRouter.get("/smtp/config", (req, res) => {
  const smtp = getSmtpConfig();
  res.json({
    isConfigured: smtp.isConfigured,
    host: smtp.host,
    port: smtp.port,
    user: smtp.user ? `${smtp.user.substring(0, 3)}...${smtp.user.substring(smtp.user.indexOf("@"))}` : "",
    isUsingEnv: !!(process.env.SMTP_USER && process.env.SMTP_PASS)
  });
});

// 1.9. Update and save SMTP Config to db config
apiRouter.post("/smtp/config", async (req, res) => {
  const { host, port, user, pass, from, testEmail } = req.body;
  
  if (!user || !pass) {
    return res.status(400).json({ error: "Gmail Account (user) and Gmail App Password (pass) are required." });
  }

  // Update in DB config
  db.config.smtp = {
    host: host || "smtp.gmail.com",
    port: parseInt(port || "465", 10),
    user: user.trim(),
    pass: pass.trim(),
    from: from || `"SwiftRescue System" <${user.trim()}>`
  };
  saveDb();

  let testSent = false;
  let testError = null;

  if (testEmail) {
    try {
      await sendRealEmail({
        to: testEmail.trim(),
        subject: "🔔 SwiftRescue SMTP Live Test Success!",
        text: `Congratulations! Your SwiftRescue SMTP credentials are functioning perfectly. Real verification links can now be delivered straight to operators' inboxes.`,
        html: `
          <div style="font-family: 'Segoe UI', Arial, sans-serif; max-width: 600px; margin: auto; padding: 30px; border: 1px solid rgba(255,255,255,0.1); border-radius: 16px; background-color: #090d16; color: #f1f5f9; box-shadow: 0 10px 30px rgba(0,0,0,0.5);">
            <div style="text-align: center; margin-bottom: 25px;">
              <span style="font-size: 40px;">🔔</span>
            </div>
            <h2 style="color: #10b981; text-align: center; font-size: 24px; margin-bottom: 15px;">SMTP Gateway Working!</h2>
            <p style="font-size: 15px; line-height: 1.6; color: #cbd5e1; text-align: center;">
              Congratulations! Your SwiftRescue real-mail gateway is fully operational.
            </p>
            <div style="background: #020617; padding: 15px; border-radius: 12px; border: 1px solid #1e293b; margin: 20px 0; font-family: monospace; text-align: left; font-size: 13px;">
              <p style="margin: 3px 0; color: #64748b;">Host: <span style="color: #cbd5e1;">${db.config.smtp.host}</span></p>
              <p style="margin: 3px 0; color: #64748b;">Port: <span style="color: #cbd5e1;">${db.config.smtp.port}</span></p>
              <p style="margin: 3px 0; color: #64748b;">User: <span style="color: #cbd5e1;">${db.config.smtp.user}</span></p>
            </div>
            <p style="font-size: 13px; color: #94a3b8; line-height: 1.5; text-align: center;">
              Any operator registering with a real Gmail address will now securely receive high-fidelity system verification links in their inbox!
            </p>
            <hr style="border: 0; border-top: 1px solid #1e293b; margin: 25px 0;">
            <p style="font-size: 11px; color: #475569; text-align: center;">SwiftRescue Professional Emergency Network</p>
          </div>
        `
      });
      testSent = true;
    } catch (err) {
      testError = err.message;
      return res.status(500).json({ error: `SMTP test connection failed: ${err.message}` });
    }
  }

  res.json({
    success: true,
    testSent,
    testError,
    message: testSent 
      ? `SMTP credentials saved & verified! A test email has been sent successfully to ${testEmail}.` 
      : "SMTP credentials saved successfully."
  });
});

// 1.95. Resend specific verification link
apiRouter.post("/auth/resend-verification", async (req, res) => {
  const { email } = req.body;
  if (!email) {
    return res.status(400).json({ error: "Email target is required." });
  }

  const user = db.users.find(u => u.email.toLowerCase() === email.toLowerCase());
  if (!user) {
    return res.status(404).json({ error: "No pending registration found for this email address." });
  }

  if (user.isVerified) {
    return res.status(400).json({ error: "This email address has already been verified." });
  }

  const smtp = getSmtpConfig();
  if (!smtp.isConfigured) {
    return res.status(400).json({ 
      error: "SMTP has not been configured. Please fill in your Gmail App Password credentials below first.", 
      smtpNotConfigured: true 
    });
  }

  const appUrl = (process.env.APP_URL || `${req.protocol}://${req.get("host")}`).replace(/\/$/, "");
  // Generate a fresh token check
  user.verificationToken = `vtok_${Date.now()}_${Math.random().toString(36).substr(2, 5)}`;
  saveDb();

  const verifyUrl = `${appUrl}/api/auth/verify-email?token=${user.verificationToken}`;

  try {
    await sendRealEmail({
      to: user.email,
      subject: "Verify your operator registration on SwiftRescue",
      text: `Hi ${user.name}, thank you for registering with SwiftRescue Smart Dispatch. To complete your activation, please click the link below to verify your email address:\n\n${verifyUrl}\n\nThank you!\nSwiftRescue Team`,
      html: `
        <div style="font-family: 'Segoe UI', Arial, sans-serif; max-width: 600px; margin: auto; padding: 30px; border: 1px solid rgba(255,255,255,0.1); border-radius: 16px; background-color: #090d16; color: #f1f5f9; box-shadow: 0 10px 30px rgba(0,0,0,0.5);">
          <h2 style="color: #ef4444; text-align: center; font-size: 24px; margin-bottom: 20px;">SwiftRescue Operator Network</h2>
          <p style="font-size: 15px; line-height: 1.5; color: #cbd5e1;">Hi <strong>${user.name}</strong>,</p>
          <p style="font-size: 15px; line-height: 1.5; color: #cbd5e1;">To activate your credentials and begin operations, please click the secure link below to verify your email address:</p>
          <div style="text-align: center; margin: 35px 0;">
            <a href="${verifyUrl}" style="background-color: #ef4444; color: #ffffff; padding: 14px 28px; text-decoration: none; font-weight: bold; border-radius: 8px; font-size: 14px; display: inline-block; box-shadow: 0 4px 12px rgba(239,68,68,0.3);">Confirm Operator Registration</a>
          </div>
          <p style="font-size: 12px; color: #64748b; margin-top: 25px;">If the button doesn't respond, copy and paste this verification code URL into your browser address bar:</p>
          <p style="font-size: 12px; font-family: monospace; background: #020617; padding: 12px; border-radius: 8px; word-break: break-all; color: #60a5fa; margin: 5px 0 20px 0;">${verifyUrl}</p>
          <hr style="border: 0; border-top: 1px solid #1e293b; margin: 25px 0;">
          <p style="font-size: 11px; color: #475569; text-align: center;">This is an automated SMTP transaction response. Please do not reply directly.</p>
        </div>
      `
    });

    res.json({ success: true, message: `A fresh verification link was dispatched to your Gmail inbox (${user.email})!` });
  } catch (err) {
    res.status(500).json({ error: `SMTP server transmission error: ${err.message}` });
  }
});

// 3. Google Sign in Simulator (Seamless integration)
apiRouter.post("/auth/google", async (req, res) => {
  const { email, name } = req.body;
  if (!email || !name) {
    res.status(400).json({ error: "Required auth parameters missing." });
    return;
  }

  // Query Supabase first to fetch existing user properties
  let existingSupabaseUser = null;
  if (supabaseClient && !isSandboxActive) {
    try {
      const { data, error } = await supabaseClient
        .from("swiftrescue_users")
        .select("*")
        .eq("email", email.toLowerCase())
        .limit(1);
      
      if (!error && data && data.length > 0) {
        existingSupabaseUser = data[0];
      }
    } catch (e) {
      console.warn("Supabase Google SSO check failed:", e.message);
    }
  }

  let user = db.users.find((u) => u.email.toLowerCase() === email.toLowerCase());
  
  if (!user && existingSupabaseUser) {
    user = {
      id: existingSupabaseUser.id,
      name: existingSupabaseUser.name,
      email: existingSupabaseUser.email.toLowerCase(),
      passwordHash: existingSupabaseUser.password_hash,
      isVerified: true,
    };
    db.users.push(user);
    saveDb();
  } else if (!user) {
    user = {
      id: `usr_g_${Date.now()}`,
      name,
      email: email.toLowerCase(),
      passwordHash: "oauth_generated",
      isVerified: true,
    };
    db.users.push(user);
    saveDb();
  }

  // Keep passwords in sync if it is a standard password
  const finalPasswordHash = user.passwordHash || "oauth_generated";

  // Supabase Sync if configured
  if (supabaseClient) {
    try {
      const { error } = await supabaseClient
        .from("swiftrescue_users")
        .upsert({
          id: user.id,
          name: user.name,
          email: user.email.toLowerCase(),
          password_hash: finalPasswordHash
        });
      if (error) {
        console.warn("Supabase SSO sync failed (ensure tables exist in Supabase):", cleanErrorMessage(error.message));
      } else {
        console.log("✅ Successfully synced Google SSO credential to Supabase.");
      }
    } catch (e) {
      console.error("Supabase Google SSO error ignored:", cleanErrorMessage(e.message));
    }
  }

  res.json({
    user: {
      id: user.id,
      email: user.email,
      name: user.name,
      isVerified: true,
    },
    token: `token_g_${user.id}_${Date.now()}`,
    message: "Authenticated via secure Google OAuth Integration successfully.",
  });
});

// 4. AI Chatbot endpoint proxy with failsafe emergency knowledge base
apiRouter.post("/chat", async (req, res) => {
  const { prompt, history } = req.body;
  if (!prompt) {
    res.status(400).json({ error: "Prompt value is required" });
    return;
  }

  // Pre-configured Medical First-Aid Smart Guidance knowledge base (for instant sub-second fallback)
  const firstAidFallbacks = {
    cardiac: `🚨 **EMERGENCY: CARDIAC ARREST FIRST-AID INSTRUCTIONS** 🚨
1. **Call 911 / Trigger Ambulance immediately** using the main pulsing SOS page button.
2. **Push Hard and Fast**: Place your hands in the center of the chest and perform Chest Compressions.
3. **Pace**: Aim for 100 to 120 compressions per minute (to the beat of 'Staying Alive').
4. **Use AED**: If an Automated External Defibrillator is nearby, power it on and follow verbal prompts immediately.
5. Do not stop compressions until the dispatch ambulance (assigned to you) arrives.`,
    bleeding: `🔴 **FIRST-AID FOR SEVERE BLEEDING** 🔴
1. **Apply Direct Pressure**: Place a sterile bandage, clean cloth, or garment firmly against the wound.
2. **Elevate**: Raise the injured limb higher than the heart if possible.
3. **Do Not Remove Cloths**: If blood seeps through, place another layer on top. Do not rip off old dressings as this restarts clotting.
4. **Tourniquet**: For severe limb arterial bleeding, apply a tight tourniquet 2 inches above the wound if trained.`,
    choking: `🗣️ **FIRST-AID FOR CHOKING (HEIMLICH MANEUVER)** 🗣️
1. **Check for Voice**: Ask "Are you choking?" If they can speak or cough loudly, encourage coughing.
2. **Perform Abdominal Thrusts**: Standing behind, wrap arms around the waist. Make a fist, grip it with the other hand, and press in and upwards forcefully just above the navel.
3. **Repeat**: Perform 5 thrusts, followed by back-blows if needed, until the blockage is expelled.`,
    stroke: `🧠 **STROKE IDENTIFICATION: - THINK F.A.S.T.** 🧠
* **F – Face Drooping**: Does one side of the face sag when smiling?
* **A – Arm Weakness**: Can they raise both arms? Does one drift downward?
* **S – Speech Difficulty**: Is their speech slurred or strange?
* **T – Time to Call Ambulance**: Any single symptom means vital minutes are ticking. Request dispatch now!`,
    accident: `🚗 **ROAD ACCIDENT FIRST-AID STEPS** 🚗
1. **Secure the Scene**: Park your vehicle safely and turn on hazard flashers to alert incoming traffic.
2. **Do Not Move Casualties**: Unless there is an active fire risk or explosion hazard, keep injured patients completely still to protect the spinal column.
3. **Clear Airways**: Ensure patients are breathing. Tilt head slightly if necessary.
4. **Control Bleeding**: Tie off deep lacerations using clean garments.`,
    default: `🏥 **SMART EMB DISPATCH ASSISTANT RESPONSE** 🏥
* **Current Status**: Your ambulance dispatch simulation status is live on your visual control panel.
* **Nearest Hospitals**: Available with dynamic ICU units, doctor listings, and bed counters on your tracking screen.
* **Pro tip**: Enter the Patient's Age, Blood Type, and Medical Laceration type so the paramedic team is fully equipped upon arrival. For burn emergencies, cover gently with sterile water-infused bandages.`
  };

  const cleanPrompt = prompt.toLowerCase();
  let matchedResponse = "";
  if (cleanPrompt.includes("cardiac") || cleanPrompt.includes("heart") || cleanPrompt.includes("cpr")) {
    matchedResponse = firstAidFallbacks.cardiac;
  } else if (cleanPrompt.includes("bleed") || cleanPrompt.includes("laceration") || cleanPrompt.includes("cut")) {
    matchedResponse = firstAidFallbacks.bleeding;
  } else if (cleanPrompt.includes("chok") || cleanPrompt.includes("throat") || cleanPrompt.includes("airway")) {
    matchedResponse = firstAidFallbacks.choking;
  } else if (cleanPrompt.includes("stroke") || cleanPrompt.includes("slur") || cleanPrompt.includes("paralyz")) {
    matchedResponse = firstAidFallbacks.stroke;
  } else if (cleanPrompt.includes("accident") || cleanPrompt.includes("crash") || cleanPrompt.includes("trauma")) {
    matchedResponse = firstAidFallbacks.accident;
  }

  // If we have Google GenAI initialized, query Gemini 3.5 Flash for smart, medically sound answers!
  if (aiClient) {
    try {
      const historyPrompt = history && history.length > 0 
        ? history.slice(-5).map((h) => `${h.sender === "user" ? "User" : "System"}: ${h.text}`).join("\n") + `\nUser: ${prompt}`
        : prompt;

      const systemInstruction = 
        "You are an empathetic, highly professional Emergency Paramedic Assistant on the SwiftRescue platform. " +
        "Provide direct, clinical, sub-second first-aid instructions using Markdown. Use bold lists and structured steps. " +
        "Clearly prefix with a life-safety warning if the situation seems dangerous. Keep instructions extremely concise, actionable, and structured " +
        "so that a stressed bystander can read them within 5 seconds. If asked about the ambulance status or hospitals, mention that the system " +
        "automatically tracks active dispatches in real-time on the live interface Map with 10-minute responsive routes. " +
        "Avoid any long introductory paragraphs. Answer straight to the point.";

      const result = await aiClient.models.generateContent({
        model: "gemini-3.5-flash",
        contents: historyPrompt,
        config: {
          systemInstruction,
          temperature: 0.5,
        },
      });

      if (result.text) {
        res.json({ text: result.text });
        return;
      }
    } catch (err) {
      console.error("Gemini API request failed, falling back to local dataset:", err.message);
    }
  }

  // Fallback if client is uninitialized or API fails
  const finalReply = matchedResponse || (
    `**[Fallback Assistant]** \n\n${firstAidFallbacks.default}\n\n*Note: To enable smart conversational responses, configure a valid GEMINI_API_KEY in the Secrets menu.*`
  );
  
  // Artificial slight delay for natural chat rhythm
  setTimeout(() => {
    res.json({ text: finalReply });
  }, 400);
});

// 5. Database Status and Sync SQL endpoint
apiRouter.get("/database/status", async (req, res) => {
  const urlConfigured = !isSandboxActive;
  const keyConfigured = !isSandboxActive;

  let isConnected = false;
  let connectionError = "";
  let stats = { usersCount: 0, casesCount: 0 };

  if (supabaseClient) {
    if (isSandboxActive) {
      isConnected = true;
      stats.usersCount = db.users?.length || 0;
      stats.casesCount = db.cases?.length || 0;
    } else {
      try {
        // Test querying to check if user tables are loaded and responsive in Supabase
        const { data: userData, error: userError } = await supabaseClient
          .from("swiftrescue_users")
          .select("id")
          .limit(1);

        if (userError) {
          connectionError = `Supabase credentials authorized, but database table access reported: "${cleanErrorMessage(userError.message || userError.details)}". Setup the schema by executing the SQL script inside Supabase SQL editor.`;
          isConnected = true; // Connection was established, but tables are missing
        } else {
          isConnected = true;
          
          // Count users
          const { count: uCount, error: countErr1 } = await supabaseClient
            .from("swiftrescue_users")
            .select("*", { count: "exact", head: true });
          if (!countErr1) stats.usersCount = uCount || 0;

          // Count cases
          const { count: cCount, error: countErr2 } = await supabaseClient
            .from("swiftrescue_cases")
            .select("*", { count: "exact", head: true });
          if (!countErr2) stats.casesCount = cCount || 0;
        }
      } catch (e) {
        connectionError = cleanErrorMessage(e.message || "Unknown schema query error");
      }
    }
  }

  res.json({
    configured: urlConfigured && keyConfigured,
    isSandbox: isSandboxActive,
    supabaseUrl: isSandboxActive ? "https://auto-sandbox.supabase.co" : activeSupabaseUrl,
    supabaseKeyMasked: isSandboxActive ? "auto_sandbox_active" : (activeSupabaseKey ? `${activeSupabaseKey.substring(0, 10)}...${activeSupabaseKey.substring(activeSupabaseKey.length - 8)}` : null),
    postgresConnectionStringMasked: activePostgresConnectionString ? `${activePostgresConnectionString.split("@")[0].substring(0, 18)}...@${activePostgresConnectionString.split("@")[1] || "pooler.supabase.com"}` : "",
    postgresConnectionStringRaw: activePostgresConnectionString || "",
    connected: isConnected,
    connectionError: connectionError || null,
    stats,
    sqliteStats: {
      users: db.users?.length || 0,
      cases: db.cases?.length || 0
    },
    sqlSchema: `-- SQL Schema Script for SwiftRescue Database Initialization
-- Execute this script inside your Supabase SQL Editor to register tables safely.

-- 1. Create Users Table
CREATE TABLE IF NOT EXISTS swiftrescue_users (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  email TEXT UNIQUE NOT NULL,
  password_hash TEXT NOT NULL,
  created_at TIMESTAMPTZ DEFAULT NOW()
);

-- 2. Create Cases Table
CREATE TABLE IF NOT EXISTS swiftrescue_cases (
  id TEXT PRIMARY KEY,
  patient_name TEXT NOT NULL,
  patient_age INT NOT NULL,
  blood_group TEXT,
  emergency_type TEXT NOT NULL,
  contact_number TEXT,
  notes TEXT,
  status TEXT NOT NULL,
  ambulance_driver TEXT,
  ambulance_plate TEXT,
  hospital_name TEXT,
  distance_km NUMERIC,
  amount NUMERIC,
  transaction_id TEXT,
  address TEXT NOT NULL,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  raw_payload JSONB
);

-- Give public access rules (disable RLS for seamless applet preview manipulation)
ALTER TABLE swiftrescue_users DISABLE ROW LEVEL SECURITY;
ALTER TABLE swiftrescue_cases DISABLE ROW LEVEL SECURITY;`
  });
});

// 5.1 Dynamic Supabase Database customization controller
apiRouter.post("/database/configure", (req, res) => {
  const { url, key } = req.body;
  reconfigureSupabase(url, key);

  if (!url || !key || url.trim() === "" || key.trim() === "") {
    res.json({ success: true, message: "Successfully reset to fully automatic cloud sandbox backup mode.", isSandbox: true });
  } else {
    res.json({ success: true, message: "Custom Supabase credentials loaded and configured successfully.", isSandbox: false });
  }
});

// 5.2 Programmatic Database table creator in code
apiRouter.post("/database/create-tables", async (req, res) => {
  const { connectionString, dbKey } = req.body;
  if (!connectionString || connectionString.trim() === "") {
    res.status(400).json({ error: "Please enter a valid PostgreSQL Connection String." });
    return;
  }

  const cleanConn = connectionString.trim();

  // Parse project ID if possible to sync with client-side REST client as well!
  let extractedProjectRef = "";
  const match = cleanConn.match(/postgres\.([a-zA-Z0-9_-]+)@/i);
  if (match && match[1]) {
    extractedProjectRef = match[1];
  } else {
    const altMatch = cleanConn.match(/@db\.([a-zA-Z0-9_-]+)\.supabase\./i);
    if (altMatch && altMatch[1]) {
      extractedProjectRef = altMatch[1];
    }
  }

  const client = new pg.Client({
    connectionString: cleanConn,
    ssl: { rejectUnauthorized: false }
  });

  try {
    await client.connect();

    // Execute table migrations
    const sql = `
      CREATE TABLE IF NOT EXISTS swiftrescue_users (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        email TEXT UNIQUE NOT NULL,
        password_hash TEXT NOT NULL,
        created_at TIMESTAMPTZ DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS swiftrescue_cases (
        id TEXT PRIMARY KEY,
        patient_name TEXT NOT NULL,
        patient_age INT NOT NULL,
        blood_group TEXT,
        emergency_type TEXT NOT NULL,
        contact_number TEXT,
        notes TEXT,
        status TEXT NOT NULL,
        ambulance_driver TEXT,
        ambulance_plate TEXT,
        hospital_name TEXT,
        distance_km NUMERIC,
        amount NUMERIC,
        transaction_id TEXT,
        address TEXT NOT NULL,
        created_at TIMESTAMPTZ DEFAULT NOW(),
        raw_payload JSONB
      );

      ALTER TABLE swiftrescue_users DISABLE ROW LEVEL SECURITY;
      ALTER TABLE swiftrescue_cases DISABLE ROW LEVEL SECURITY;
    `;

    await client.query(sql);
    await client.end();

    // Save connection string persistently in local config file
    reconfigurePostgres(cleanConn);

    // If an Anon Key was also entered, configure the client-side REST connector immediately!
    if (extractedProjectRef && dbKey) {
      const generatedUrl = `https://${extractedProjectRef}.supabase.co`;
      reconfigureSupabase(generatedUrl, dbKey);
    } else if (extractedProjectRef) {
      const generatedUrl = `https://${extractedProjectRef}.supabase.co`;
      if (activeSupabaseKey) {
        reconfigureSupabase(generatedUrl, activeSupabaseKey);
      } else {
        reconfigureSupabase(generatedUrl, "placeholder_anon_key");
      }
    }

    res.json({
      success: true,
      message: "🎉 Success! The swiftrescue_users and swiftrescue_cases tables have been successfully created inside your live cloud Supabase database, and row-level security is disabled for synchronous access."
    });
  } catch (err) {
    console.error("Failed to execute database migration code:", err);
    res.status(500).json({
      error: `Failed to create tables programmatically: ${err.message}. Please double-check the connection URI password spelling, and make sure that your Supabase instance allows standard incoming socket traffic.`
    });
    try { await client.end(); } catch (e) {}
  }
});

// 6. Get Cases list (Merge or fetch from Supabase if connected)
apiRouter.get("/cases", async (req, res) => {
  if (supabaseClient) {
    try {
      const { data, error } = await supabaseClient
        .from("swiftrescue_cases")
        .select("*")
        .order("created_at", { ascending: false });

      if (!error && data) {
        const mapped = data.map((c) => {
          if (c.raw_payload) {
            return c.raw_payload;
          }
          return {
            id: c.id,
            patient: {
              name: c.patient_name,
              age: c.patient_age,
              bloodGroup: c.blood_group,
              emergencyType: c.emergency_type,
              contactNumber: c.contact_number,
              additionalNotes: c.notes,
            },
            status: c.status,
            currentLocation: {
              address: c.address,
              lat: 220,
              lng: 80,
            },
            ambulance: {
              driverName: c.ambulance_driver,
              plateNumber: c.ambulance_plate,
              driverPhone: "+92 321 4567890",
              rating: 4.8,
              etaMinutes: 2,
              currentSpeedKph: 55,
              latitude: 220,
              longitude: 80
            },
            hospital: {
              name: c.hospital_name,
              distanceKm: parseFloat(c.distance_km) || 2.1,
              availableBeds: 20,
              availableIcuBeds: 4,
              assignedRoom: "Emergency Trauma Unit",
              onDutyDoctor: "Dr. Muhammad Irfan",
              rating: 4.9,
              latitude: 220,
              longitude: 80,
              imageUrl: ""
            },
            createdAt: c.created_at,
            invoiceDetails: c.amount ? {
              invoiceId: `INV-${c.id}`,
              totalAmount: c.amount,
              baseFare: 120,
              distanceFare: c.amount - 120,
              transactionId: c.transaction_id,
              timestamp: c.created_at,
            } : null
          };
        });
        res.json(mapped);
        return;
      } else {
        if (error) console.log("Supabase info (seamless fallback to local cache):", cleanErrorMessage(error.message));
      }
    } catch (err) {
      console.log("Supabase status (using local database fallback):", cleanErrorMessage(err?.message || err));
    }
  }

  // Fallback to local DB list
  res.json(db.cases || []);
});

// 7. Save Case details (Always persistent to file, and also to Supabase if connected)
apiRouter.post("/cases", async (req, res) => {
  const caseData = req.body;
  if (!caseData || !caseData.id) {
    res.status(400).json({ error: "Invalid case data payload structure." });
    return;
  }

  // Save locally
  if (!db.cases) db.cases = [];
  db.cases = db.cases.filter((c) => c.id !== caseData.id);
  db.cases.unshift(caseData);
  saveDb();

  // Save to Supabase if connected
  if (supabaseClient) {
    try {
      const dbRow = {
        id: caseData.id,
        patient_name: caseData.patient?.name || "Anonymous Patient",
        patient_age: caseData.patient?.age || 0,
        blood_group: caseData.patient?.bloodGroup || "O+",
        emergency_type: caseData.patient?.emergencyType || "Other Emergency",
        contact_number: caseData.patient?.contactNumber || "",
        notes: caseData.patient?.additionalNotes || "",
        status: caseData.status,
        ambulance_driver: caseData.ambulance?.driverName || "",
        ambulance_plate: caseData.ambulance?.plateNumber || "",
        hospital_name: caseData.hospital?.name || "",
        distance_km: caseData.hospital?.distanceKm || 0,
        amount: caseData.invoiceDetails?.totalAmount || 0,
        transaction_id: caseData.invoiceDetails?.transactionId || "",
        address: caseData.currentLocation?.address || "",
        created_at: new Date().toISOString(),
        raw_payload: caseData
      };

      const { error } = await supabaseClient
        .from("swiftrescue_cases")
        .upsert(dbRow);

      if (error) {
        console.log("Supabase case sync info:", cleanErrorMessage(error.message));
      } else {
        console.log("✅ Case synchronized successfully into Supabase.");
      }
    } catch (err) {
      console.log("Supabase case sync fallback active:", cleanErrorMessage(err.message));
    }
  }

  res.json({ success: true, message: "Emergency case saved successfully (local file-db synced)." });
});

// 8. Platform Customer Support / User Guide Chatbot Endpoint
apiRouter.post("/support-chat", async (req, res) => {
  const { prompt, history } = req.body;
  if (!prompt) {
    res.status(400).json({ error: "Prompt value is required" });
    return;
  }

  const systemInstruction = 
    "You are 'SwiftRescue Guide', a helpful, professional, and friendly Customer Support & User Guide Chatbot " +
    "specializing in assisting users on how to use SwiftRescue, explaining its visual components, settings, " +
    "and application flow. Keep your language clear, objective, and structured using Markdown.\n\n" +
    "When explaining, reference these real product features and how they work:\n" +
    "- **Visual Maps & Search**: The map layout is designed modeled after Nazimabad, Karachi (shows Nazimabad No. 3, Sir Syed Park, Shalimar Ground, Sir Shah Suleman Road). Users can type custom addresses or search, and change views (Standard, Satellite, Terrain).\n" +
    "- **Candidate Radar Search**: Pinging SOS launches a live radar scanner. It visualizes exactly 5 nearby ambulance cards on different coordinates on the map. The system will select one of these ambulances completely at random on scanning completion.\n" +
    "- **3-Second Completion Tune**: Once the ambulance drops the patient off at the hospital destination, a beautiful double-harmonic celebration melody plays for exactly 3 seconds.\n" +
    "- **Google SSO authentication**: Users can simulate Google Single Sign-on or type a custom Gmail address in the login popup to verify and link accounts.\n\n" +
    "Provide actionable, step-by-step assistance. Do not present mock telemetry lines. Be concise and human.";

  if (aiClient) {
    try {
      const historyPrompt = history && history.length > 0
        ? history.slice(-5).map((h) => `${h.sender === "user" ? "User" : "System"}: ${h.text}`).join("\n") + `\nUser: ${prompt}`
        : prompt;

      const result = await aiClient.models.generateContent({
        model: "gemini-3.5-flash",
        contents: historyPrompt,
        config: {
          systemInstruction,
          temperature: 0.7,
        },
      });

      if (result.text) {
        res.json({ text: result.text });
        return;
      }
    } catch (err) {
      console.error("Gemini support chatbot failed, using fallback:", err.message);
    }
  }

  // Fallback response matching details
  const fallbackSupportResponse = `👋 Hello! I am your SwiftRescue Customer Support Guide. Here is how you can get started:

1. **How to Dispatch**: Enter an address (e.g. *Nazimabad Block 3*) in the 'Address' field, submit patient details, and hit **SOS Dispatch**!
2. **Radar Candidates**: You will see a satellite sweep that displays exactly 5 candidate ambulances in real-time. On completion, one of these is chosen **randomly** to drive to you!
3. **Double Celebration Melody**: When the ambulance completes the route and delivers you safely to the hospital, a sweet 3-second electronic completion melody will play.
4. **Interactive Google Account Sign-In**: Click "Verify & Connect with Gmail ID" on the splash screen to select or enter a custom Gmail profile.

Let me know if you would like me to explain any step in detail!`;

  res.json({ text: fallbackSupportResponse });
});
