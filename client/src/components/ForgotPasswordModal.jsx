// ─────────────────────────────────────────────────────────────
// src/components/ForgotPasswordModal.jsx
// 3-step: Enter email → Enter OTP → Set new password
// ─────────────────────────────────────────────────────────────

import { useState, useRef, useEffect } from 'react';
import toast from 'react-hot-toast';

const API = (import.meta.env.VITE_API_URL || '/api').replace(/\/$/, '');

export default function ForgotPasswordModal({ onClose }) {
  const [step, setStep] = useState(1); // 1=email, 2=otp, 3=new password, 4=success
  const [email, setEmail] = useState('');
  const [otp, setOtp] = useState(['', '', '', '', '', '']);
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [showPw, setShowPw] = useState(false);
  const [loading, setLoading] = useState(false);
  const [resendTimer, setResendTimer] = useState(0);
  const otpRefs = useRef([]);

  // Resend countdown
  useEffect(() => {
    if (resendTimer > 0) {
      const t = setTimeout(() => setResendTimer((v) => v - 1), 1000);
      return () => clearTimeout(t);
    }
  }, [resendTimer]);

  useEffect(() => {
    const fn = (e) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', fn);
    return () => window.removeEventListener('keydown', fn);
  }, [onClose]);

  // ── Step 1: Request OTP ──
  async function handleRequestOtp(e) {
    e.preventDefault();
    if (!email) return toast.error('Enter your email');
    setLoading(true);
    try {
      const res = await fetch(`${API}/auth/forgot-password/request-otp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email }),
      });
      const json = await res.json();
      if (!json.success) throw new Error(json.message);
      toast.success('OTP sent to your email');
      setStep(2);
      setResendTimer(60);
      setTimeout(() => otpRefs.current[0]?.focus(), 100);
    } catch (err) {
      toast.error(err.message || 'Failed to send OTP');
    } finally { setLoading(false); }
  }

  // ── OTP input handling ──
  function handleOtpChange(index, value) {
    if (!/^\d?$/.test(value)) return;
    const newOtp = [...otp];
    newOtp[index] = value;
    setOtp(newOtp);
    if (value && index < 5) otpRefs.current[index + 1]?.focus();
  }

  function handleOtpKeyDown(index, e) {
    if (e.key === 'Backspace' && !otp[index] && index > 0) {
      otpRefs.current[index - 1]?.focus();
    }
  }

  function handleOtpPaste(e) {
    e.preventDefault();
    const pasted = e.clipboardData.getData('text').replace(/\D/g, '').slice(0, 6);
    const newOtp = [...otp];
    pasted.split('').forEach((d, i) => { newOtp[i] = d; });
    setOtp(newOtp);
    otpRefs.current[Math.min(pasted.length, 5)]?.focus();
  }

  // ── Step 2: Verify OTP ──
  async function handleVerifyOtp(e) {
    e.preventDefault();
    const otpString = otp.join('');
    if (otpString.length !== 6) return toast.error('Enter all 6 digits');
    setLoading(true);
    try {
      const res = await fetch(`${API}/auth/forgot-password/verify-otp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, otp: otpString }),
      });
      const json = await res.json();
      if (!json.success) throw new Error(json.message);
      toast.success('OTP verified!');
      setStep(3);
    } catch (err) {
      toast.error(err.message || 'Invalid OTP');
    } finally { setLoading(false); }
  }

  // ── Step 3: Reset Password ──
  async function handleResetPassword(e) {
    e.preventDefault();
    if (!newPassword || newPassword.length < 8) return toast.error('Password must be at least 8 characters');
    if (newPassword !== confirmPassword) return toast.error('Passwords do not match');
    setLoading(true);
    try {
      const res = await fetch(`${API}/auth/forgot-password/reset-password`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, otp: otp.join(''), newPassword }),
      });
      const json = await res.json();
      if (!json.success) throw new Error(json.message);
      setStep(4);
    } catch (err) {
      toast.error(err.message || 'Failed to reset password');
    } finally { setLoading(false); }
  }

  // ── Resend OTP ──
  async function handleResend() {
    if (resendTimer > 0) return;
    setLoading(true);
    try {
      const res = await fetch(`${API}/auth/forgot-password/request-otp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email }),
      });
      const json = await res.json();
      if (!json.success) throw new Error(json.message);
      setOtp(['', '', '', '', '', '']);
      toast.success('New OTP sent');
      setResendTimer(60);
      setTimeout(() => otpRefs.current[0]?.focus(), 100);
    } catch (err) {
      toast.error(err.message || 'Failed');
    } finally { setLoading(false); }
  }

  const STEPS = ['Email', 'Verify OTP', 'New Password'];

  return (
    <div className="fixed inset-0 z-50 bg-slate-900/70 backdrop-blur-sm flex items-center justify-center p-4 animate-fade-in"
      onClick={onClose}>
      <div className="bg-white rounded-2xl shadow-elevated w-full max-w-md" onClick={(e) => e.stopPropagation()}>

        {/* Header */}
        <div className="px-6 py-5 border-b border-slate-100 flex items-center justify-between">
          <div>
            <h3 className="font-display font-bold text-slate-900 text-lg">Reset Password</h3>
            {step < 4 && <p className="text-xs text-slate-400 mt-0.5">Step {step} of 3 — {STEPS[step - 1]}</p>}
          </div>
          <button onClick={onClose} className="btn-icon text-slate-400 hover:text-slate-600">✕</button>
        </div>

        {/* Progress bar */}
        {step < 4 && (
          <div className="h-1 bg-slate-100">
            <div className="h-1 bg-brand-500 transition-all duration-500"
              style={{ width: `${(step / 3) * 100}%` }} />
          </div>
        )}

        <div className="p-6">
          {/* ── Step 1: Email ── */}
          {step === 1 && (
            <form onSubmit={handleRequestOtp} className="space-y-5">
              <div className="text-center mb-2">
                <div className="w-14 h-14 rounded-2xl bg-brand-50 border border-brand-100 flex items-center justify-center text-3xl mx-auto mb-3">📧</div>
                <p className="text-sm text-slate-500">Enter your registered email address and we'll send you a 6-digit OTP.</p>
              </div>
              <div>
                <label className="input-label">Email Address</label>
                <input type="email" value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  className="input-field" placeholder="you@company.com"
                  required autoFocus />
              </div>
              <button type="submit" disabled={loading} className="btn-primary w-full justify-center">
                {loading ? (
                  <span className="flex items-center gap-2">
                    <span className="h-4 w-4 animate-spin rounded-full border-2 border-white border-t-transparent" />
                    Sending OTP...
                  </span>
                ) : 'Send OTP →'}
              </button>
            </form>
          )}

          {/* ── Step 2: OTP ── */}
          {step === 2 && (
            <form onSubmit={handleVerifyOtp} className="space-y-5">
              <div className="text-center mb-2">
                <div className="w-14 h-14 rounded-2xl bg-emerald-50 border border-emerald-100 flex items-center justify-center text-3xl mx-auto mb-3">🔐</div>
                <p className="text-sm text-slate-500">
                  OTP sent to <strong className="text-slate-700">{email}</strong>
                </p>
                <p className="text-xs text-slate-400 mt-1">Check your inbox and enter the 6-digit code below.</p>
              </div>

              {/* OTP input boxes */}
              <div className="flex justify-center gap-2" onPaste={handleOtpPaste}>
                {otp.map((digit, i) => (
                  <input
                    key={i}
                    ref={(el) => (otpRefs.current[i] = el)}
                    type="text" inputMode="numeric"
                    maxLength={1} value={digit}
                    onChange={(e) => handleOtpChange(i, e.target.value)}
                    onKeyDown={(e) => handleOtpKeyDown(i, e)}
                    className={`w-12 h-14 text-center text-xl font-bold rounded-xl border-2 outline-none transition ${
                      digit
                        ? 'border-brand-500 bg-brand-50 text-brand-700'
                        : 'border-slate-200 bg-slate-50 text-slate-900 focus:border-brand-400'
                    }`}
                  />
                ))}
              </div>

              <button type="submit" disabled={loading || otp.join('').length !== 6}
                className="btn-primary w-full justify-center disabled:opacity-50">
                {loading ? (
                  <span className="flex items-center gap-2">
                    <span className="h-4 w-4 animate-spin rounded-full border-2 border-white border-t-transparent" />
                    Verifying...
                  </span>
                ) : 'Verify OTP →'}
              </button>

              {/* Resend */}
              <p className="text-center text-sm text-slate-500">
                Didn't receive it?{' '}
                {resendTimer > 0 ? (
                  <span className="text-slate-400">Resend in {resendTimer}s</span>
                ) : (
                  <button type="button" onClick={handleResend}
                    className="text-brand-600 hover:text-brand-700 font-medium">
                    Resend OTP
                  </button>
                )}
              </p>

              <button type="button" onClick={() => setStep(1)}
                className="text-xs text-slate-400 hover:text-slate-600 w-full text-center">
                ← Change email
              </button>
            </form>
          )}

          {/* ── Step 3: New Password ── */}
          {step === 3 && (
            <form onSubmit={handleResetPassword} className="space-y-4">
              <div className="text-center mb-2">
                <div className="w-14 h-14 rounded-2xl bg-blue-50 border border-blue-100 flex items-center justify-center text-3xl mx-auto mb-3">🔑</div>
                <p className="text-sm text-slate-500">Set your new password. Make it strong!</p>
              </div>

              <div>
                <label className="input-label">New Password</label>
                <div className="relative">
                  <input type={showPw ? 'text' : 'password'}
                    value={newPassword} onChange={(e) => setNewPassword(e.target.value)}
                    className="input-field pr-10" placeholder="Min 8 characters" required autoFocus />
                  <button type="button" onClick={() => setShowPw(!showPw)}
                    className="absolute right-3 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-600">
                    {showPw ? '🙈' : '👁️'}
                  </button>
                </div>

                {/* Password strength */}
                {newPassword && (
                  <div className="mt-2">
                    <div className="flex gap-1 mb-1">
                      {[
                        newPassword.length >= 8,
                        /[A-Z]/.test(newPassword),
                        /[0-9]/.test(newPassword),
                        /[^A-Za-z0-9]/.test(newPassword),
                      ].map((met, i) => (
                        <div key={i} className={`h-1 flex-1 rounded-full transition-all ${met ? 'bg-emerald-400' : 'bg-slate-200'}`} />
                      ))}
                    </div>
                    <p className="text-[0.625rem] text-slate-400">
                      {newPassword.length < 8 ? '8+ characters' : /[A-Z]/.test(newPassword) && /[0-9]/.test(newPassword) && /[^A-Za-z0-9]/.test(newPassword) ? '💪 Strong password' : 'Add uppercase, numbers, symbols'}
                    </p>
                  </div>
                )}
              </div>

              <div>
                <label className="input-label">Confirm Password</label>
                <input type="password" value={confirmPassword}
                  onChange={(e) => setConfirmPassword(e.target.value)}
                  className={`input-field ${confirmPassword && confirmPassword !== newPassword ? 'border-red-400 focus:border-red-400 focus:ring-red-100' : ''}`}
                  placeholder="Re-enter password" required />
                {confirmPassword && confirmPassword !== newPassword && (
                  <p className="text-xs text-red-500 mt-1">Passwords do not match</p>
                )}
              </div>

              <button type="submit"
                disabled={loading || !newPassword || newPassword.length < 8 || newPassword !== confirmPassword}
                className="btn-primary w-full justify-center mt-2 disabled:opacity-50">
                {loading ? (
                  <span className="flex items-center gap-2">
                    <span className="h-4 w-4 animate-spin rounded-full border-2 border-white border-t-transparent" />
                    Resetting...
                  </span>
                ) : 'Reset Password →'}
              </button>
            </form>
          )}

          {/* ── Step 4: Success ── */}
          {step === 4 && (
            <div className="text-center py-4">
              <div className="w-16 h-16 rounded-full bg-emerald-100 flex items-center justify-center text-4xl mx-auto mb-4">✅</div>
              <h3 className="font-display font-bold text-slate-900 text-xl mb-2">Password Reset!</h3>
              <p className="text-slate-500 text-sm mb-6">
                Your password has been reset successfully. You can now log in with your new password.
              </p>
              <button onClick={onClose} className="btn-primary w-full justify-center">
                Go to Login →
              </button>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
