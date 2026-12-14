import Mailgun from "mailgun.js";
// Load .env file (Node built-in)
try { process.loadEnvFile(); } catch (err) { if (err.code !== "ENOENT") throw err; }

async function sendSimpleMessage() {
  const mailgun = new Mailgun(FormData); // Node's built-in FormData
  const mg = mailgun.client({
    username: "api",
    key: process.env.MAILGUN_API_KEY || "API_KEY",
  });
  try {
    const data = await mg.messages.create("mg.myotext.org", {
      from: "Mailgun Sandbox <postmaster@mg.myotext.org>",
      to: ["Andrew Varsanyi <avarsanyi2@huskers.unl.edu>"],
      subject: "Hello Andrew Varsanyi",
      text: "Congratulations Andrew Varsanyi, you just sent an email with Mailgun! You are truly awesome!",
    });

    console.log("Email sent successfully!");
    console.log(data);
  } catch (error) {
    console.log("Error sending email:");
    console.log(error);
  }
}

sendSimpleMessage();
