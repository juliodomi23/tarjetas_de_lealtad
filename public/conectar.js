document.getElementById('form').addEventListener('submit', async e => {
 e.preventDefault();
 const button = e.target.querySelector('button'); button.disabled = true;
 try {
  const params = new URLSearchParams(location.search);
  const r = await fetch('/api/integration/authorize', {method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({
   slug:e.target.slug.value.trim(),clave:e.target.clave.value,state:params.get('state'),redirect_uri:params.get('redirect_uri')
  })});
  const data = await r.json();
  if (!r.ok) throw Error(data.error);
  location.assign(data.url);
 } catch(e) { document.getElementById('error').textContent = e.message; button.disabled = false; }
});
