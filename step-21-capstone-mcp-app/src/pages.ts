// Sign-in aur consent pages: saada HTML + thora sa JavaScript, koi framework nahi.
// Claude ya ChatGPT connector jodte waqt user ko yahi pages dikhte hain.

const STYLE = `
  *{box-sizing:border-box} body{margin:0;min-height:100vh;display:grid;place-items:center;
  font-family:system-ui,-apple-system,Segoe UI,sans-serif;background:#f4f1ec;color:#1f1d1a}
  main{width:min(380px,92vw);background:#fff;border:1px solid #e4ded4;border-radius:14px;padding:28px}
  h1{font-size:1.35rem;margin:0 0 4px} p.sub{margin:0 0 20px;color:#6b645a;font-size:.92rem}
  label{display:block;font-size:.85rem;margin:12px 0 4px;color:#4a443c}
  input{width:100%;padding:10px 12px;border:1px solid #d6cfc3;border-radius:8px;font-size:1rem}
  button{width:100%;margin-top:18px;padding:11px;border:0;border-radius:8px;font-size:1rem;cursor:pointer;
  background:#2f5d50;color:#fff} button.secondary{background:#fff;color:#2f5d50;border:1px solid #2f5d50}
  button:disabled{opacity:.6;cursor:wait} .toggle{margin-top:14px;text-align:center;font-size:.88rem}
  .toggle a{color:#2f5d50} .err{color:#a33;font-size:.88rem;min-height:1.2em;margin-top:10px}
  .scopes{background:#f7f4ef;border-radius:8px;padding:10px 14px;font-size:.9rem;margin:8px 0}`;

// Better Auth ke oauthProviderClient jaisa: URL ki signed query se oauth_query banata hai,
// taake sign-in / consent ke baad OAuth flow wahin se chale jahan ruka tha.
const OAUTH_QUERY_JS = `
  function oauthQuery(){
    const p=new URLSearchParams(location.search);
    if(!p.has("sig"))return null;
    const names=new Set(p.getAll("ba_param"));
    if(!names.size)return null;
    const out=new URLSearchParams();
    for(const [k,v] of p.entries()) if(k==="sig"||k==="ba_param"||names.has(k)) out.append(k,v);
    return out.toString();
  }
  async function post(path, body){
    const r=await fetch("/api/auth"+path,{method:"POST",credentials:"include",
      headers:{"Content-Type":"application/json"},body:JSON.stringify(body)});
    const data=await r.json().catch(()=>({}));
    if(!r.ok) throw new Error(data.message||data.error_description||("Request failed ("+r.status+")"));
    return data;
  }`;

function page(title: string, body: string, script: string): Response {
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title>
<style>${STYLE}</style></head><body><main>${body}</main><script>${OAUTH_QUERY_JS}${script}</script></body></html>`;
  return new Response(html, {
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      // Clickjacking se bachao: yeh page kisi aur site ke iframe mein na khule.
      "X-Frame-Options": "DENY",
      "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; form-action 'self'",
      "Referrer-Policy": "no-referrer",
    },
  });
}

export function signInPage(): Response {
  return page(
    "Sign in · Noor's MCP server",
    `<h1>SupplyLoop</h1><p class="sub" id="sub">Sign in to connect SupplyLoop to your AI assistant.</p>
     <form id="f">
       <div id="nameRow" hidden><label for="name">Your name</label><input id="name" autocomplete="name"></div>
       <label for="email">Email</label><input id="email" type="email" required autocomplete="email">
       <label for="password">Password</label><input id="password" type="password" required minlength="8" autocomplete="current-password">
       <button id="go" type="submit">Sign in</button>
       <div class="err" id="err" role="alert"></div>
     </form>
     <div class="toggle"><a href="#" id="toggle">New here? Create an account</a></div>`,
    `
    let signUp=new URLSearchParams(location.search).get("prompt")==="create";
    const $=id=>document.getElementById(id);
    function render(){
      $("nameRow").hidden=!signUp; $("go").textContent=signUp?"Create account":"Sign in";
      $("sub").textContent=signUp?"Create an account. You'll get your own company as its manager.":"Sign in to connect SupplyLoop to your AI assistant.";
      $("toggle").textContent=signUp?"Already have an account? Sign in":"New here? Create an account";
      $("password").autocomplete=signUp?"new-password":"current-password";
    }
    $("toggle").onclick=e=>{e.preventDefault();signUp=!signUp;render();};
    render();
    $("f").onsubmit=async e=>{
      e.preventDefault(); $("err").textContent=""; $("go").disabled=true;
      const q=oauthQuery(), email=$("email").value.trim(), password=$("password").value;
      try{
        let data;
        if(signUp){
          await post("/sign-up/email",{name:$("name").value.trim()||email.split("@")[0],email,password});
          data=q?await post("/oauth2/continue",{created:true,oauth_query:q}):{};
        }else{
          data=await post("/sign-in/email",q?{email,password,oauth_query:q}:{email,password});
        }
        if(data&&data.url){location.href=data.url;return;}
        $("sub").textContent="You're signed in. You can close this tab.";
      }catch(err){$("err").textContent=err.message;}
      finally{$("go").disabled=false;}
    };`,
  );
}

export function consentPage(): Response {
  return page(
    "Allow access · Noor's MCP server",
    `<h1>Allow access?</h1>
     <p class="sub"><strong id="client">An app</strong> wants to use your company's SupplyLoop data (purchases, shipments, stock and jobs).</p>
     <div class="scopes" id="scopes"></div>
     <p class="sub">After you choose, you'll go back to <strong id="dest">the app</strong>. Only allow apps you added yourself.</p>
     <button id="allow">Allow</button>
     <button id="deny" class="secondary">Deny</button>
     <div class="err" id="err" role="alert"></div>`,
    `
    const $=id=>document.getElementById(id);
    const params=new URLSearchParams(location.search);
    // Scopes saada text ki tarah dikhao (textContent: HTML inject nahi ho sakta).
    $("scopes").textContent="Requested access: "+(params.get("scope")||"basic profile").split(" ").join(", ");
    // Jis site par code wapas jayega us ka host dikhao, taake jaali app (phishing) pehchani ja sake.
    try{$("dest").textContent=new URL(params.get("redirect_uri")||"").host;}catch{}
    // Client ka naam self-asserted hai: sirf text ki tarah dikhao, logo kabhi load nahi karte.
    fetch("/api/auth/oauth2/public-client?client_id="+encodeURIComponent(params.get("client_id")||""),{credentials:"include"})
      .then(r=>r.ok?r.json():null).then(c=>{if(c&&c.client_name)$("client").textContent=c.client_name;}).catch(()=>{});
    async function decide(accept){
      $("err").textContent=""; $("allow").disabled=$("deny").disabled=true;
      try{
        const data=await post("/oauth2/consent",{accept,oauth_query:oauthQuery()});
        if(data.url){location.href=data.url;return;}
      }catch(err){$("err").textContent=err.message;}
      $("allow").disabled=$("deny").disabled=false;
    }
    $("allow").onclick=()=>decide(true);
    $("deny").onclick=()=>decide(false);`,
  );
}

/**
 * Step 7: jis user ki kai companies hon, connect karte waqt yahan ek chunta hai. Token sirf usi company ka banta
 * hai. List Better Auth deta hai (sirf is user ki memberships), aur set-active khud membership check karta hai.
 */
export function chooseCompanyPage(): Response {
  return page(
    "Choose a company · Noor's MCP server",
    `<h1>Choose a company</h1><p class="sub">You belong to more than one company. This connection will work in the one you pick. To work in another, reconnect.</p>
     <div id="list">Loading…</div>
     <div class="err" id="err" role="alert"></div>`,
    `
    const $=id=>document.getElementById(id);
    async function pick(id){
      $("err").textContent="";
      for(const b of document.querySelectorAll("#list button")) b.disabled=true;
      try{
        await post("/organization/set-active",{organizationId:id});
        const data=await post("/oauth2/continue",{postLogin:true,oauth_query:oauthQuery()});
        if(data&&data.url){location.href=data.url;return;}
        $("err").textContent="Could not continue. Close this tab and connect again.";
      }catch(err){$("err").textContent=err.message;}
      for(const b of document.querySelectorAll("#list button")) b.disabled=false;
    }
    fetch("/api/auth/organization/list",{credentials:"include"}).then(r=>r.json()).then(orgs=>{
      const list=$("list"); list.textContent="";
      if(!Array.isArray(orgs)||!orgs.length){list.textContent="No companies found. Sign in again.";return;}
      for(const o of orgs){
        const b=document.createElement("button"); b.type="button"; b.className="secondary";
        b.textContent=o.name; b.onclick=()=>pick(o.id); list.appendChild(b);
      }
    }).catch(()=>{$("list").textContent="";$("err").textContent="Could not load your companies.";});`,
  );
}
