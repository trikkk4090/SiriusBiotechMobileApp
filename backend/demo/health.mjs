const responses = await Promise.all([
  fetch('http://127.0.0.1:8080/health'),
  fetch('http://127.0.0.1:8081/'),
  fetch('http://mailpit:8025/readyz'),
]);
if (!responses.every(r => r.ok) || !(await responses[0].json()).demo) process.exit(1);
