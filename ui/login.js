const loginForm = document.getElementById("loginForm");
const loginButton = document.getElementById("loginButton");
const loginMessage = document.getElementById("loginMessage");

function setLoginMessage(message, tone = "neutral") {
  loginMessage.textContent = message;
  loginMessage.style.color =
    tone === "error" ? "#b33f52" : tone === "success" ? "#166534" : "#64748b";
}

loginForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  const formData = new FormData(loginForm);
  const email = String(formData.get("email") || "").trim();
  const password = String(formData.get("password") || "").trim();

  if (!email || !password) {
    setLoginMessage("Username/email and password are required.", "error");
    return;
  }

  loginButton.disabled = true;
  setLoginMessage("Signing in...");

  try {
    const response = await fetch("/api/login", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ email, password }),
    });
    const data = await response.json();
    if (!response.ok) {
      throw new Error(data.error || "Login failed");
    }
    setLoginMessage("Login successful. Redirecting...", "success");
    window.location.href = "/";
  } catch (error) {
    setLoginMessage(error.message, "error");
    loginButton.disabled = false;
  }
});
