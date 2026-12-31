"use client";

import { useState } from "react";

export default function LoginForm() {
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [message, setMessage] = useState("");
  const [tone, setTone] = useState("neutral");
  const [submitting, setSubmitting] = useState(false);

  async function handleSubmit(event) {
    event.preventDefault();

    if (!email.trim() || !password.trim()) {
      setMessage("Email and password are required.");
      setTone("error");
      return;
    }

    setSubmitting(true);
    setMessage("Signing in...");
    setTone("neutral");

    try {
      const response = await fetch("/api/auth/login", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          email: email.trim(),
          password,
        }),
      });

      const data = await response.json();

      if (!response.ok) {
        throw new Error(data.error || "Login failed");
      }

      window.location.href = "/";
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "Login failed");
      setTone("error");
      setSubmitting(false);
    }
  }

  return (
    <main className="login-shell">
      <section className="login-card">
        <div className="login-card__top">
          <div className="brand-stack">
            <span aria-label="Heyreach X TeamRocket" className="brand-mark brand-mark--lg" role="img">
              <img alt="" className="brand-mark__rocket" src="/wtrxheyreach.png" />
              <img alt="" className="brand-mark__heyreach" src="/wtrxheyreach.png" />
            </span>
            <div>
              <p className="eyebrow">TeamRocket X HeyReach</p>
              <h1>Sales Nav Scraper</h1>
            </div>
          </div>
        </div>

        <form className="login-card__body login-form" onSubmit={handleSubmit}>
          <label className="field">
            <span>Email</span>
            <input
              autoComplete="username"
              name="email"
              type="email"
              value={email}
              onChange={(event) => setEmail(event.target.value)}
              required
            />
          </label>

          <label className="field">
            <span>Password</span>
            <input
              autoComplete="current-password"
              name="password"
              type="password"
              value={password}
              onChange={(event) => setPassword(event.target.value)}
              required
            />
          </label>

          <div className="form-footer">
            <p className={`form-message form-message--${tone}`}>{message}</p>
            <button className="button" disabled={submitting} type="submit">
              {submitting ? "Signing In..." : "Continue"}
            </button>
          </div>
        </form>
      </section>
    </main>
  );
}
