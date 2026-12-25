const response = await fetch('http://127.0.0.1:8080/health');
const health = await response.json();
if (!response.ok || !health.ok || health.database !== "postgresql" || health.demo || health.model !== 'ready') process.exit(1);
if (health.mail === 'mailpit' && !(await fetch('http://mailpit:8025/readyz')).ok) process.exit(1);
if (!(await fetch('http://127.0.0.1:8081/')).ok) process.exit(1);
