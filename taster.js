// taster.js — the shared taster account module for The Hungry Fork.
//
// index.html and menu.html each used to carry a byte-identical copy of this
// modal, its styles and its logic: ~460 duplicated lines per page. That is how
// the Cloudflare Turnstile widget ended up on index.html and not on menu.html,
// leaving the signup endpoint reachable from a page with no bot check at all.
// One copy, loaded by both pages, is the fix.
//
// Load it AFTER the page markup and BEFORE the page's own inline script:
//
//   <link rel="stylesheet" href="/taster.css">          (in <head>)
//   <script>window.TASTER = {successLabel:'…', onSuccess:function(){…}};</script>
//   <script src="/taster.js"></script>
//   <script> …the page's own code… </script>
//
// The page supplies only what actually differs between the two: the label and
// action of the button on the final success step.

// ── PAGE CONFIG ──
var TASTER = window.TASTER || {};
function tasterSuccessAction(){
  closeTasterModal();
  if(typeof TASTER.onSuccess==='function')TASTER.onSuccess();
}

// ── SHARED STATE ──
// var, not let: the page's inline script runs after this file and reads these.
var currentTaster=null, currentSession=null, pendingVerificationTicket=null;

// ── TOAST ──
// Was defined identically in both pages; it lives here now because the module
// below depends on it.
// r47 (Sebastian, 30 Oct: no black messages): showToast is only for "this did not happen" (white, dark red words);
// nothing says "done" any more, except a button whose action shows nowhere else (doneOn: "Copied ✓" for 2 s).
function showToast(msg){const t=document.getElementById('toast');if(!t)return;t.setAttribute('role','alert');t.textContent=msg;t.classList.add('show');clearTimeout(t._h);t._h=setTimeout(()=>t.classList.remove('show'),4500);}
function doneOn(btn,words,ms){if(!btn||!btn.isConnected)return;if(btn.dataset.was===undefined)btn.dataset.was=btn.innerHTML;btn.textContent=words;btn.classList.add('is-done');clearTimeout(btn._doneT);btn._doneT=setTimeout(function(){if(btn.dataset.was!==undefined){btn.innerHTML=btn.dataset.was;delete btn.dataset.was;}btn.classList.remove('is-done');},ms||2200);}

// ── PHONE CONFIRMATION ──
//
// A Colombian mobile is ten digits starting with 3 — and so are plenty of US
// numbers. Typed without +57, "3193760213" parses as a perfectly valid US
// number in Iowa, so the code goes to a stranger, the real user never gets it,
// and we pay for the message. The server cannot tell the difference; only the
// person holding the phone can.
//
// So before spending an SMS we show the number the way the server will read it
// and ask. Deliberately permissive: when this cannot confidently normalize the
// input it returns null, no question is asked, and the server stays the
// authority on what is valid. Being stricter here than the API would block
// real users.
function tasterUsPreview(raw){
  const d=String(raw||'').replace(/\D/g,'');
  let ten=null;
  if(d.length===10)ten=d;
  else if(d.length===11&&d[0]==='1')ten=d.slice(1);
  if(!ten)return null;
  if(ten[0]<'2'||ten[3]<'2')return null; // area code and exchange can't start with 0 or 1
  return '+1 ('+ten.slice(0,3)+') '+ten.slice(3,6)+'-'+ten.slice(6);
}

var tasterAgreed={signup:false,reset:false};

// Returns true when the send may proceed.
function tasterPhoneAgreed(flow,phone,err){
  if(tasterAgreed[flow])return true;
  const preview=tasterUsPreview(phone);
  if(!preview)return true; // can't read it — let the server answer
  const box=document.getElementById(flow+'-confirm');
  const num=document.getElementById(flow+'-confirm-num');
  const btn=document.getElementById(flow+'-send-btn');
  if(!box||!num)return true;
  if(err)err.style.display='none';
  num.textContent=preview;
  box.hidden=false;
  if(btn)btn.hidden=true;
  return false;
}

function tasterConfirmPhone(flow){
  tasterAgreed[flow]=true;
  tasterHideConfirm(flow);
  if(flow==='signup')sendSignupOtp(); else sendResetOtp();
}

function tasterCancelPhone(flow){
  tasterAgreed[flow]=false;
  tasterHideConfirm(flow);
  document.getElementById(flow+'-phone')?.focus();
}

function tasterHideConfirm(flow){
  const box=document.getElementById(flow+'-confirm');
  const btn=document.getElementById(flow+'-send-btn');
  if(box)box.hidden=true;
  if(btn)btn.hidden=false;
}

// Editing the number withdraws the confirmation — otherwise someone could
// approve one number and send to another.
function tasterPhoneEdited(flow){
  tasterAgreed[flow]=false;
  tasterHideConfirm(flow);
}

// ── THE PHONE BOX (r30, Sebastian 13 Oct) ──
// "+1 (555) 000-0000" stays in the box, and the digits take the places of the
// grey ones as they are typed: "+1 (518) 55" then "5) 000-0000" in grey. The +1
// is fixed (accounts are US numbers: someone without one sees it and does not
// try), so only the ten digits are typed, and they are easier to check than ten
// digits in a row. A pasted or saved number in any shape ("+1 518-554-0137",
// "15185540137") is put in the same shape.
var HF_PHONE_REST='(555) 000-0000';
// ── r42 (Sebastian, 22 Oct): photos and PDFs in the conversations ──
// A photo is made smaller on this phone before it goes up: at most 1600 px on its long side, as a JPEG (a 4 MB
// picture becomes about 300 KB, and an iPhone's HEIC becomes a JPEG). A PDF goes as it is, up to 10 MB. The file
// then goes straight to the storage, to the one-time address the server gave (hfFileUpload).
var HF_FILE_MAX=10*1024*1024;
function hfFileSize(n){n=Number(n)||0;return n>=1048576?(n/1048576).toFixed(1).replace(/\.0$/,'')+' MB':Math.max(1,Math.round(n/1024))+' KB';}
function hfFilePrepare(file){
  return new Promise(function(resolve,reject){
    if(!file){reject(new Error('No file chosen.'));return;}
    var type=String(file.type||'').toLowerCase(),name=String(file.name||'');
    if(type==='application/pdf'||(!type&&/\.pdf$/i.test(name))){
      if(file.size<1){reject(new Error('This file is empty.'));return;}
      if(file.size>HF_FILE_MAX){reject(new Error('A PDF can be up to 10 MB. This one is '+hfFileSize(file.size)+'.'));return;}
      resolve({blob:file,name:name||'file.pdf',mime:'application/pdf',size:file.size,kind:'pdf'});return;
    }
    if(!/^image\//.test(type)&&!/\.(heic|heif|jpe?g|png|webp)$/i.test(name)){reject(new Error('Only photos and PDF files can be sent.'));return;}
    var url=URL.createObjectURL(file),img=new Image(),done=false;
    var fail=function(msg){if(done)return;done=true;URL.revokeObjectURL(url);reject(new Error(msg));};
    img.onload=function(){
      try{
        var w=img.naturalWidth||img.width,h=img.naturalHeight||img.height;
        if(!w||!h){fail('This photo can not be opened here. Please send a JPG or PNG.');return;}
        var k=Math.min(1,1600/Math.max(w,h)),c=document.createElement('canvas');
        c.width=Math.max(1,Math.round(w*k));c.height=Math.max(1,Math.round(h*k));
        var g=c.getContext('2d');g.fillStyle='#fff';g.fillRect(0,0,c.width,c.height);g.drawImage(img,0,0,c.width,c.height);
        c.toBlob(function(b){
          if(done)return;
          if(!b){fail('This photo could not be prepared. Please try another one.');return;}
          if(b.size>HF_FILE_MAX){fail('This photo is too big.');return;}
          done=true;URL.revokeObjectURL(url);
          resolve({blob:b,name:(name.replace(/\.[^.]*$/,'')||'photo')+'.jpg',mime:'image/jpeg',size:b.size,kind:'photo',width:c.width,height:c.height});
        },'image/jpeg',0.85);
      }catch(e){fail('This photo could not be prepared. Please try another one.');}
    };
    img.onerror=function(){fail('This photo can not be opened here. Please send a JPG or PNG.');};
    img.src=url;
  });
}
function hfFileUpload(url,prep){
  return fetch(url,{method:'PUT',headers:{'content-type':prep.mime,'x-upsert':'false'},body:prep.blob}).then(function(r){
    if(!r.ok)throw new Error(r.status===413?'The file is too big (10 MB at most).':'The file could not be sent. Please try again.');
    return true;
  },function(){throw new Error('The file could not be sent. Check the connection and try again.');});
}

function hfPhoneTen(value){
  var raw=String(value||''), d=raw.replace(/\D/g,'');
  if(/^\s*\+\s*1/.test(raw))d=d.slice(1);          // "+1 518…": the country code
  else if(d.length===11&&d[0]==='1')d=d.slice(1);  // "1 518…" in full
  d=d.replace(/^1/,'');                            // an area code never starts with 1: a 1 typed first is the country code
  return d.slice(0,10);
}
function hfPhoneShape(d){
  if(!d)return '';
  return '('+d.slice(0,3)+(d.length>=3?') '+d.slice(3,6):'')+(d.length>=6?'-'+d.slice(6,10):'');
}
function hfPhonePaint(box){
  var g=box&&box.parentNode&&box.parentNode.querySelector('.hf-phone-ghost');
  if(!g)return;
  g.firstChild.textContent=box.value;
  g.lastChild.textContent=HF_PHONE_REST.slice(box.value.length);
}
// Puts a number in a phone box from code (the "Log in instead" link), shaped.
function hfPhoneSet(id,value){
  var box=document.getElementById(id);
  if(!box)return;
  box.value=hfPhoneShape(hfPhoneTen(value));box._hfPrev=box.value;hfPhonePaint(box);
}
function hfPhoneBox(box){
  if(!box||box._hfPhone)return;
  box._hfPhone=true;
  var wrap=document.createElement('span');
  wrap.className='hf-phone';
  box.parentNode.insertBefore(wrap,box);
  wrap.innerHTML='<span class="hf-phone-cc" aria-hidden="true">+1</span><span class="hf-phone-ghost" aria-hidden="true"><i></i><em></em></span>';
  wrap.appendChild(box);
  box.setAttribute('inputmode','tel');
  box.removeAttribute('placeholder');
  box._hfPrev='';
  box.addEventListener('input',function(e){
    var prev=box._hfPrev||'', d=hfPhoneTen(box.value);
    // A bracket, space or dash deleted with Backspace takes the digit before it with it.
    if(e&&e.inputType&&e.inputType.indexOf('delete')===0&&box.value.length<prev.length&&d.length>=hfPhoneTen(prev).length)d=d.slice(0,-1);
    var shaped=hfPhoneShape(d);
    if(box.value!==shaped){
      box.value=shaped;
      try{box.setSelectionRange(shaped.length,shaped.length);}catch(err){}
    }
    box._hfPrev=shaped;
    hfPhonePaint(box);
  });
  hfPhonePaint(box);
}
// Ten digits typed: the number the server will read.
function hfPhoneFull(id){var b=document.getElementById(id);return !!b&&hfPhoneTen(b.value).length===10;}

// ── MODAL MARKUP ──
// Injected rather than duplicated in both pages. Appended to <body>; the modal
// is a fixed-position overlay, so its position in the document does not matter.
const TASTER_MODAL_HTML = `
<!-- TASTER AUTH MODAL -->
<div class="t-overlay" id="taster-modal">
  <div class="t-box">
    <div class="t-header">
      <h3>🍴 Hungry for Your Opinion</h3>
      <button class="t-close" onclick="closeTasterModal()">✕</button>
    </div>
    <div class="t-body">

      <!-- STEP 0: Choose login or signup -->
      <div class="t-step active" id="t-step-0">
        <div class="t-choice-header">
          <span class="t-choice-icon">🍽️</span>
          <div class="t-choice-title">Welcome, Taster!</div>
          <div class="t-choice-sub">Log in or create your free account to rate dishes and take part in each restaurant's rewards.</div>
        </div>
        <div class="t-choice" style="margin-top:1.25rem;">
          <button class="t-btn" onclick="goTStep(1)">Log In</button>
          <button class="t-btn-ghost" onclick="goTStep(10)">New Taster? Join Us 🍴</button>
        </div>
      </div>

      <!-- STEP 1: LOGIN - phone + PIN -->
      <div class="t-step" id="t-step-1">
        <div class="t-label">Log In</div>
        <div class="t-sub">Enter your phone number and 6-digit PIN.</div>
        <input class="t-input" id="login-phone" type="tel" autocomplete="tel-national" aria-label="Phone number (US)">
        <input class="t-input" id="login-pin" type="password" placeholder="6-digit PIN" maxlength="6" inputmode="numeric">
        <div class="t-err" id="login-err">Invalid phone or PIN. Please try again.</div>
        <button class="t-btn" onclick="doLogin()">Log In</button>
        <div class="t-resend"><a onclick="goTStep(20)">Forgot your PIN?</a></div>
        <button class="t-btn-ghost" onclick="goTStep(0)">← Back</button>
      </div>

      <!-- STEP 30 (r43): a staff account on a phone or computer it has not used yet -->
      <div class="t-step" id="t-step-30">
        <div class="t-label">Confirm this device</div>
        <div class="t-sub" id="dev-sent-to">This account works for a restaurant, so a new phone or computer needs a code. We sent a 4-digit code by text message to your phone.</div>
        <input class="t-input t-input-code" id="dev-otp" type="text" inputmode="numeric" pattern="[0-9]*" placeholder="0000" maxlength="4" autocomplete="one-time-code" aria-label="The 4-digit code">
        <div class="t-err" id="dev-otp-err"></div>
        <button class="t-btn" id="dev-otp-btn" onclick="confirmDevice()">Confirm</button>
        <div class="t-resend">Didn't get it? <a onclick="resendDeviceCode()">Send a new code</a></div>
        <div class="t-hint">After this, this device is trusted for 60 days.</div>
        <button class="t-btn-ghost" onclick="pendingDevice=null;goTStep(1)">← Back</button>
      </div>

      <!-- STEP 20: RESET - phone -->
      <div class="t-step" id="t-step-20">
        <div class="t-label">Reset your PIN</div>
        <div class="t-sub">Enter your phone number and we'll send you a verification code.</div>
        <input class="t-input" id="reset-phone" type="tel" autocomplete="tel-national" aria-label="Phone number (US)" oninput="tasterPhoneEdited('reset')">
        <div class="t-hint">US numbers only — we can't text other countries yet.</div>
        <div class="t-err" id="reset-phone-err"></div>
        <div id="ts-reset" style="margin:0 0 .75rem;"></div>
        <button class="t-btn" id="reset-send-btn" onclick="sendResetOtp()">Send Code</button>
        <div class="t-confirm" id="reset-confirm" hidden>
          <div class="t-confirm-q">We'll text <span class="t-confirm-num" id="reset-confirm-num"></span>.<br>Is that the right number?</div>
          <button class="t-btn" onclick="tasterConfirmPhone('reset')">Yes, send the code</button>
          <button class="t-btn-ghost" onclick="tasterCancelPhone('reset')">No, let me fix it</button>
        </div>
        <button class="t-btn-ghost" onclick="goTStep(1)">← Back</button>
      </div>

      <!-- STEP 21: RESET - code -->
      <div class="t-step" id="t-step-21">
        <div class="t-label">Enter your code</div>
        <div class="t-sub" id="reset-sent-to">We sent a 4-digit code to your number.</div>
        <input class="t-input t-input-code" id="reset-otp" type="number" placeholder="0000" maxlength="4" autocomplete="one-time-code">
        <div class="t-err" id="reset-otp-err"></div>
        <button class="t-btn" onclick="verifyResetOtp()">Verify</button>
        <div class="t-resend">Didn't get it? <a onclick="goTStep(20)">Resend code</a></div>
      </div>

      <!-- STEP 22: RESET - new PIN -->
      <div class="t-step" id="t-step-22">
        <div class="t-label">Create a new PIN</div>
        <div class="t-sub">Choose a new 6-digit PIN. Keep it safe!</div>
        <input class="t-input" id="reset-pin" type="password" placeholder="New 6-digit PIN" maxlength="6" inputmode="numeric">
        <input class="t-input" id="reset-pin2" type="password" placeholder="Confirm new PIN" maxlength="6" inputmode="numeric">
        <div class="t-err" id="reset-pin-err"></div>
        <button class="t-btn" onclick="doResetPin()">Save New PIN</button>
      </div>

      <!-- STEP 10: SIGNUP - phone + OTP -->
      <div class="t-step" id="t-step-10">
        <div class="t-label">Step 1 of 3 — Verify your number</div>
        <div class="t-sub">We'll send a 4-digit code to confirm it's really you.</div>
        <input class="t-input" id="signup-phone" type="tel" autocomplete="tel-national" aria-label="Phone number (US)" oninput="tasterPhoneEdited('signup')">
        <div class="t-hint">US numbers only — we can't text other countries yet.</div>
        <div class="t-err" id="signup-phone-err">Please enter a valid phone number.</div>
        <div id="ts-signup" style="margin:0 0 .75rem;"></div>
        <button class="t-btn" id="signup-send-btn" onclick="sendSignupOtp()">Send Code</button>
        <div class="t-confirm" id="signup-confirm" hidden>
          <div class="t-confirm-q">We'll text <span class="t-confirm-num" id="signup-confirm-num"></span>.<br>Is that the right number?</div>
          <button class="t-btn" onclick="tasterConfirmPhone('signup')">Yes, send the code</button>
          <button class="t-btn-ghost" onclick="tasterCancelPhone('signup')">No, let me fix it</button>
        </div>
        <button class="t-btn-ghost" onclick="goTStep(0)">← Back</button>
      </div>

      <!-- STEP 11: SIGNUP - enter OTP -->
      <div class="t-step" id="t-step-11">
        <div class="t-label">Step 1 of 3 — Enter your code</div>
        <div class="t-sub" id="signup-sent-to">We sent a 4-digit code to your number.</div>
        <input class="t-input t-input-code" id="signup-otp" type="number" placeholder="0000" maxlength="4" autocomplete="one-time-code">
        <div class="t-err" id="signup-otp-err">Invalid code. Please try again.</div>
        <button class="t-btn" onclick="verifySignupOtp()">Verify</button>
        <div class="t-resend">Didn't get it? <a onclick="goTStep(10)">Resend code</a></div>
      </div>

      <!-- STEP 12: SIGNUP - personal info -->
      <div class="t-step" id="t-step-12">
        <div class="t-label">Step 2 of 3 — Your profile</div>
        <div class="t-sub">Tell us a little about yourself.</div>
        <input class="t-input" id="signup-first" type="text" placeholder="First name" autocomplete="given-name">
        <input class="t-input" id="signup-last" type="text" placeholder="Last name" autocomplete="family-name">
        <div style="margin-bottom:0.85rem;">
          <div style="font-size:0.75rem;color:var(--muted);font-family:'Inter',sans-serif;margin-bottom:0.4rem;">Date of birth</div>
          <div style="display:flex;gap:0.5rem;">
            <select class="t-select" id="signup-dob-month" style="margin-bottom:0;flex:2;">
              <option value="">Month</option>
              <option value="01">January</option>
              <option value="02">February</option>
              <option value="03">March</option>
              <option value="04">April</option>
              <option value="05">May</option>
              <option value="06">June</option>
              <option value="07">July</option>
              <option value="08">August</option>
              <option value="09">September</option>
              <option value="10">October</option>
              <option value="11">November</option>
              <option value="12">December</option>
            </select>
            <select class="t-select" id="signup-dob-day" style="margin-bottom:0;flex:1;">
              <option value="">Day</option>
              <option>1</option><option>2</option><option>3</option><option>4</option><option>5</option>
              <option>6</option><option>7</option><option>8</option><option>9</option><option>10</option>
              <option>11</option><option>12</option><option>13</option><option>14</option><option>15</option>
              <option>16</option><option>17</option><option>18</option><option>19</option><option>20</option>
              <option>21</option><option>22</option><option>23</option><option>24</option><option>25</option>
              <option>26</option><option>27</option><option>28</option><option>29</option><option>30</option>
              <option>31</option>
            </select>
            <select class="t-select" id="signup-dob-year" style="margin-bottom:0;flex:1.5;">
              <option value="">Year</option>
            </select>
          </div>
        </div>
        <select class="t-select" id="signup-gender">
          <option value="">Select gender</option>
          <option value="male">Male</option>
          <option value="female">Female</option>
          <option value="non-binary">Non-binary</option>
          <option value="other">Other</option>
        </select>
        <div class="t-err" id="signup-info-err">Please fill in all fields.</div>
        <button class="t-btn" onclick="validateStep12()">Continue →</button>
      </div>

      <!-- STEP 13: SIGNUP - PIN + privacy -->
      <div class="t-step" id="t-step-13">
        <div class="t-label">Step 3 of 3 — Create your PIN</div>
        <div class="t-sub">Choose a 6-digit PIN to log in next time. Keep it safe!</div>
        <input class="t-input" id="signup-pin" type="password" placeholder="6-digit PIN" maxlength="6" inputmode="numeric">
        <input class="t-input" id="signup-pin2" type="password" placeholder="Confirm PIN" maxlength="6" inputmode="numeric">
        <div class="t-checkbox-row">
          <input type="checkbox" id="signup-privacy">
          <label for="signup-privacy">I agree to the <a href="/privacy?nt=1" target="_blank" rel="noopener" style="color:var(--red);">Privacy Policy</a> and <a href="/terms?nt=1" target="_blank" rel="noopener" style="color:var(--red);">Terms of Service</a>.</label>
        </div>
        <div class="t-checkbox-row">
          <input type="checkbox" id="signup-promos">
          <label for="signup-promos">I'd like to receive promotions and special offers.</label>
        </div>
        <div class="t-err" id="signup-pin-err">Please check your PIN and accept the privacy policy.</div>
        <button class="t-btn" onclick="doSignup()">Create My Account 🍴</button>
        <button class="t-btn-ghost" onclick="goTStep(12)">← Back</button>
      </div>

      <!-- STEP 99: SUCCESS -->
      <div class="t-step" id="t-step-99">
        <div style="text-align:center; padding:1rem 0;">
          <div style="font-size:3rem; margin-bottom:1rem;">🎉</div>
          <div style="font-family:'Cormorant Garamond',serif; font-size:1.2rem; font-weight:700; color:var(--red); margin-bottom:0.5rem;" id="t-welcome-msg">Welcome!</div>
          <div style="font-family:'Inter',sans-serif; font-size:0.9rem; color:var(--muted); margin-bottom:1.5rem;">You're now logged in. Let's rate some dishes!</div>
          <button class="t-btn" id="t-success-btn" onclick="tasterSuccessAction()">Continue</button>
        </div>
      </div>

    </div>
  </div>
</div>

`;

(function mountTasterModal(){
  const host=document.createElement('div');
  host.innerHTML=TASTER_MODAL_HTML;
  while(host.firstChild)document.body.appendChild(host.firstChild);
  const sb=document.getElementById('t-success-btn');
  if(sb&&TASTER.successLabel)sb.textContent=TASTER.successLabel;
  hfPinBoxes();
  ['login-phone','reset-phone','signup-phone'].forEach(function(id){hfPhoneBox(document.getElementById(id));});
})();

// ── PIN BOXES: the number keypad only (Sebastian, 7 Oct) ──
// A PIN is six digits, but iPhones show the full letter keyboard for any
// password box, whatever inputmode says, and a letter then fails with an
// error. So on iPhones and iPads (and only there), where the browser can draw
// dots in a plain text box, the five PIN boxes become text boxes that ask for
// the number keypad and show dots. Everywhere else they stay password boxes:
// Android already shows the number keypad for those, and a password box is
// what screen readers and password managers treat as secret (review, 8 Oct).
// Either way anything that is not a digit is dropped as it is typed or
// pasted, and only six digits are kept.
function hfPinBoxes(ids){
  var ua=navigator.userAgent||'';
  var ios=/iPhone|iPad|iPod/.test(ua)||(/Macintosh/.test(ua)&&navigator.maxTouchPoints>1);   // iPads say "Macintosh"
  var dots=ios&&!!(window.CSS&&CSS.supports&&CSS.supports('-webkit-text-security','disc'));
  (ids||['login-pin','reset-pin','reset-pin2','signup-pin','signup-pin2']).forEach(function(id){
    var box=document.getElementById(id);
    if(!box)return;
    box.setAttribute('inputmode','numeric');
    box.setAttribute('pattern','[0-9]*');
    // The login box may be filled from a saved PIN. The new-PIN boxes are not
    // marked "new-password": that is what makes browsers offer a long strong
    // password, which a six-digit box cannot take (review, 8 Oct). If Safari
    // suggests one anyway, passwordrules keeps it to six digits.
    if(id==='login-pin'||id==='me-pin-cur'||id==='me-phone-pin')box.setAttribute('autocomplete','current-password');
    else box.setAttribute('passwordrules','minlength: 6; maxlength: 6; required: digit; allowed: digit;');
    box.removeAttribute('maxlength');           // so a pasted "12 34 56" still fits
    if(dots){
      box.type='text';
      box.style.setProperty('-webkit-text-security','disc');
      box.setAttribute('autocorrect','off');
      box.setAttribute('autocapitalize','off');
      box.spellcheck=false;
    }
    box.addEventListener('input',function(){
      var d=box.value.replace(/\D/g,'').slice(0,6);
      if(box.value!==d)box.value=d;
    });
  });
}

// ── SESSION ──
function saveSession(t,s){localStorage.setItem('hf_taster',JSON.stringify({taster:t,session:s}));currentTaster=t;currentSession=s;updateNavBtn();}
function loadSession(){
  try{
    const raw=localStorage.getItem('hf_taster');
    if(raw){
      const parsed=JSON.parse(raw);
      if(parsed&&parsed.taster){currentTaster=parsed.taster;currentSession=parsed.session||null;}
      else{currentTaster=parsed;currentSession=null;}
      updateNavBtn();
    }
  }catch(e){}
}
function logout(){localStorage.removeItem('hf_taster');try{sessionStorage.removeItem('hf_inbox');}catch(e){}if(typeof HF_INBOX!=='undefined'){HF_INBOX.data=null;HF_INBOX.problem=null;HF_INBOX.who=undefined;}currentTaster=null;currentSession=null;if(typeof closeMyInfo==='function')closeMyInfo();updateNavBtn();/* r47: no message */;}

// ── CORNER ACCOUNT MENU ──
//
// The account links used to be two buttons in each page footer, plus a third
// copy rebuilt by hand inside menu.html's cave view. Three copies of the same
// three links, and the cave one had to be re-rendered on every login state
// change or it went stale. One fixed control in the top-right corner replaces
// all of them: it is injected here, it re-renders itself from currentTaster,
// and it is the only place that decides what a signed-in taster may see.
//
// Since 8 Oct the corner is a row of round buttons (Sebastian's picture 12):
//   [bell] [role] [☰]
// the bell for anyone logged in (the restaurant answered you), the role icon
// for staff (key = owner, clipboard = manager, chef hat = crew, his eagle for
// the platform admin; it goes to the manager page and carries the count of
// guest messages waiting), and the ☰, which is now personal only.
// 24 Nov 2026 (Sebastian's pictures): logged out, a chef in a circle takes the ☰'s place — the invitation to log in (the
// ☰ only held "Log In" then). Logged in, the round "Check In" badge sits left of the bell: one tap shows the visit code
// for the waiter (My Visits). Each site paints them in its own colours (taster.css; havana/theme.css).
var HF_CHECKIN_SVG = '<svg class="hf-badge" viewBox="0 0 100 100" width="100%" height="100%" aria-hidden="true" focusable="false">'
+ '<defs><clipPath id="hf-badge-clip"><circle cx="50" cy="50" r="46"/></clipPath></defs>'
+ '<circle cx="50" cy="50" r="47" class="hf-b-face" stroke-width="5"/>'
+ '<path d="M17 46 A33 33 0 0 1 83 46" fill="none" class="hf-b-arc" stroke-width="3.2" stroke-linecap="round"/>'
+ '<path class="hf-b-ink" d="M21 26v13a4 4 0 0 0 3 3.9V66h3.4V42.9a4 4 0 0 0 3-3.9V26h-1.9v11h-1.5V26h-1.8v11h-1.5V26h-1.8v11h-1.5V26z"/>'
+ '<path class="hf-b-ink" d="M76.5 26c-4.6 1.8-6.3 9-6.3 16h3V66h3.3z"/>'
+ '<g class="hf-b-ink"><path fill-rule="evenodd" d="M36 24h11v11H36zm2.3 2.3v6.4h6.4v-6.4zM53 24h11v11H53zm2.3 2.3v6.4h6.4v-6.4zM36 41h11v11H36zm2.3 2.3v6.4h6.4v-6.4z"/>'
+   '<rect x="40" y="28" width="3" height="3"/><rect x="57" y="28" width="3" height="3"/><rect x="40" y="45" width="3" height="3"/>'
+   '<rect x="50" y="41" width="3.4" height="3.4"/><rect x="55" y="44" width="3.4" height="3.4"/><rect x="60.6" y="41" width="3.4" height="3.4"/>'
+   '<rect x="50" y="48.6" width="3.4" height="3.4"/><rect x="58" y="49" width="6" height="3.4"/><rect x="50" y="36.6" width="3.4" height="3.4"/></g>'
+ '<g clip-path="url(#hf-badge-clip)"><rect x="0" y="67" width="100" height="40" class="hf-b-band"/></g>'
+ '<text x="50" y="87" text-anchor="middle" class="hf-b-text">Check In</text></svg>';
var HF_CHEF_SVG = '<svg viewBox="0 0 100 100" width="100%" height="100%" aria-hidden="true" focusable="false">'
+ '<g class="hf-chef"><path d="M33 40c-8.3-1.2-12.6-7.6-11.4-14.1 1.3-6.8 8.1-10.6 14.4-8.9C38.9 11 44 7.6 50 7.6s11.1 3.4 14 9.4c6.3-1.7 13.1 2.1 14.4 8.9 1.2 6.5-3.1 12.9-11.4 14.1z"/>'
+ '<path d="M34 42.5h32v7.5H34z"/><circle cx="50" cy="62" r="13"/>'
+ '<path d="M22 100c0-15 9.8-24.6 20.6-26.6L50 84.6l7.4-11.2C68.2 75.4 78 85 78 100z"/></g>'
+ '<g class="hf-chef-cut"><path d="M44.5 21c2-2.6 7.6-3.2 9.6 1.2" fill="none" stroke-width="2.4" stroke-linecap="round"/>'
+ '<circle cx="50" cy="88" r="2.4" stroke="none"/><circle cx="50" cy="95.5" r="2.4" stroke="none"/></g></svg>';
// r69 (25 Nov 2026, Sebastian 04:06, his two pictures): a site may have its own Check In and log-in pictures —
// site.js → corner: { checkin: 'scan' } draws the QR-scan sign with "Check in" under it (blue on white), and
// corner.login is a picture for the log-in button (Havana: his chef, white on blue). The Hungry Fork keeps its own.
var HF_SCAN_SVG = '<svg class="hf-badge hf-scan" viewBox="0 0 100 100" width="100%" height="100%" aria-hidden="true" focusable="false">'
+ '<circle cx="50" cy="50" r="48" class="hf-s-face" stroke-width="2"/>'
+ '<g class="hf-s-ink" fill="none" stroke-width="5" stroke-linejoin="round">'
+   '<rect x="31.5" y="16.5" width="14" height="14" rx="3.5"/><rect x="54.5" y="16.5" width="14" height="14" rx="3.5"/><rect x="31.5" y="39.5" width="14" height="14" rx="3.5"/></g>'
+ '<g class="hf-s-dot"><rect x="52" y="37" width="5" height="19" rx="2.5"/><rect x="52" y="44.5" width="14" height="5" rx="2.5"/>'
+   '<rect x="64" y="37" width="5" height="7" rx="2.5"/><rect x="64" y="51" width="5" height="5" rx="1.8"/></g>'
+ '<text x="50" y="79" text-anchor="middle" class="hf-s-text">Check in</text></svg>';
var HF_CORNER_SITE = (window.HF_SITE && window.HF_SITE.corner) || {};
var HF_CORNER_HTML =
  '<div class="hf-corner" id="hf-corner">'
+   '<div class="hf-corner-bar">'
+     '<button class="hf-checkin'+(HF_CORNER_SITE.checkin === 'scan' ? ' hf-checkin-scan' : '')+'" id="hf-checkin" type="button" aria-label="Check in: show your visit code to the waiter" hidden>'
+       (HF_CORNER_SITE.checkin === 'scan' ? HF_SCAN_SVG : HF_CHECKIN_SVG)+'</button>'
+     '<button class="hf-bell" id="hf-bell" type="button" aria-label="Notifications" aria-expanded="false" aria-controls="hf-bell-panel" hidden>'
+       '<svg viewBox="0 0 24 24" width="21" height="21" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">'
+         '<path d="M6 16.5V11a6 6 0 0 1 12 0v5.5l1.6 2.1H4.4z"/><path d="M9.8 20.6a2.4 2.4 0 0 0 4.4 0"/></svg>'
+       '<b class="hf-count" hidden></b>'
+     '</button>'
+     '<a class="hf-role" id="hf-role" href="/manager" hidden><b class="hf-count" hidden></b></a>'
+     '<button class="hf-corner-toggle" id="hf-corner-toggle" type="button" aria-label="Account menu" aria-expanded="false" aria-controls="hf-corner-items">'
+       '<span></span><span></span><span></span><i class="hf-corner-dot"></i>'
+     '</button>'
+     '<button class="hf-login'+(HF_CORNER_SITE.login ? ' hf-login-pic' : '')+'" id="hf-login" type="button" aria-label="Log in">'
+       (HF_CORNER_SITE.login ? '<img src="'+HF_CORNER_SITE.login+'" alt="" width="44" height="44" draggable="false">' : HF_CHEF_SVG)+'</button>'
+   '</div>'
+   '<div class="hf-bell-panel" id="hf-bell-panel" role="region" aria-label="Notifications" data-keep hidden></div>'
+   '<div class="hf-corner-items" id="hf-corner-items"></div>'
+ '</div>';

// first_name is whatever the taster typed at signup, so it never goes into
// innerHTML raw.
function hfEsc(s){
  return String(s==null?'':s)
    .replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;')
    .replace(/"/g,'&quot;').replace(/'/g,'&#39;');
}

function openCornerMenu(){
  const root=document.getElementById('hf-corner');
  if(!root)return;
  hfBellClose();
  root.classList.add('open');
  const t=document.getElementById('hf-corner-toggle');
  if(t)t.setAttribute('aria-expanded','true');
}
function closeCornerMenu(){
  const root=document.getElementById('hf-corner');
  if(!root)return;
  root.classList.remove('open');
  const t=document.getElementById('hf-corner-toggle');
  if(t)t.setAttribute('aria-expanded','false');
}
function toggleCornerMenu(){
  const root=document.getElementById('hf-corner');
  if(!root)return;
  if(root.classList.contains('open'))closeCornerMenu();else openCornerMenu();
}

var HF_ME_ICON='<svg class="hf-me-ic" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="8" r="3.6"/><path d="M4.8 20a7.2 7.2 0 0 1 14.4 0"/></svg>';
var HF_ME_CHEV='<svg class="hf-me-ch" viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 6l6 6-6 6"/></svg>';
// Kept under its old name because saveSession, loadSession and logout all call
// it, on both pages.
function updateNavBtn(){
  const root=document.getElementById('hf-corner');
  const list=document.getElementById('hf-corner-items');
  if(!list)return;

  const items=[];
  if(currentTaster){
    // r28 (Sebastian, 12 Oct): the handle is always beside the name: "Hi, Johan (Johan_I)".
    // r30 (Sebastian, 12 Oct, picture A): tapping it opens My information. Its letters are blue; no other sign.
    items.push({label:'Hi, '+(currentTaster.first_name||'there')+(currentTaster.username?' ('+currentTaster.username+')':''), act:'me', cls:'hf-corner-name', aria:'My information'});
    // Sebastian's order (7 Oct): My Reservations first, then My Tastings,
    // then My Visits, then Log Out. My Reservations goes straight to the
    // booking page's own list rather than a fourth overlay copied onto every
    // page.
    items.push({label:'My Reservations', href:'/reservations#mine'});
    items.push({label:'My Tastings', act:'tastings'});
    items.push({label:'My Visits', act:'visits'});
    // The manager page is not in here any more (Sebastian, 8 Oct): this menu is
    // the person's own, and the restaurant's door is the role icon beside it.
    items.push({label:'Log Out', act:'logout'});
  }else{
    items.push({label:'Log In', act:'login'});
  }

  list.innerHTML=items.map(function(it,i){
    const style=' style="--d:'+(i*45)+'ms"';
    const cls='hf-corner-item'+(it.cls?' '+it.cls:'');
    const text=hfEsc(it.label);
    if(it.kind==='label')return '<div class="'+cls+'"'+style+'>'+text+'</div>';
    if(it.href)return '<a class="'+cls+'" href="'+it.href+'"'+style+'>'+text+'</a>';
    if(it.act==='me')return '<button type="button" class="'+cls+'" data-act="me"'+style+' aria-label="'+hfEsc(it.label)+' — '+it.aria+'">'+HF_ME_ICON+'<span>'+text+'</span>'+HF_ME_CHEV+'</button>';
    return '<button type="button" class="'+cls+'" data-act="'+it.act+'"'+style+'>'+text+'</button>';
  }).join('');

  if(root)root.classList.toggle('signed-in',!!currentTaster);
  hfPaintHeader();
}

// ── THE BELL AND THE ROLE ICON (Sebastian, 8 Oct) ──
// Two flags decide whether the role icon is drawn at all: is_platform_admin is
// Sebastian, above every restaurant, and is_restaurant_admin marks an account
// that holds a role somewhere (the roles API keeps it in step), so ordinary
// customers never pay for a request to find out they are not managers. Neither
// is a permission: manager.html asks the server what the account may do.
function hfPaintHeader(){
  var bell=document.getElementById('hf-bell'), roleBtn=document.getElementById('hf-role');
  if(!bell||!roleBtn)return;
  var staff=!!(currentTaster&&(currentTaster.is_platform_admin||currentTaster.is_restaurant_admin));
  bell.hidden=!currentTaster;
  // 24 Nov: logged in, the Check In badge and the ☰; logged out, only the chef (log in)
  var ck=document.getElementById('hf-checkin'), lg=document.getElementById('hf-login'), tg=document.getElementById('hf-corner-toggle');
  if(ck)ck.hidden=!currentTaster;
  if(lg)lg.hidden=!!currentTaster;
  if(tg)tg.hidden=!currentTaster;
  if(!currentTaster)closeCornerMenu();
  // r60 (24 Nov): the role at THIS website's restaurant (the server answers for this website only); none here → no icon
  var role=staff?(hfStaffRole()||'manager'):'';     // the clipboard until the server says which
  if(role==='none')staff=false;
  roleBtn.hidden=!staff;
  if(staff){
    if(roleBtn.getAttribute('data-role')!==role){
      roleBtn.setAttribute('data-role',role);
      var n=roleBtn.querySelector('.hf-count');
      roleBtn.innerHTML=hfRoleIcon(role);
      if(n)roleBtn.appendChild(n);
    }
  }else roleBtn.removeAttribute('data-role');
  // The page titles make room (taster.css): staff have three buttons.
  document.body.classList.toggle('hf-has-bell',!!currentTaster);
  document.body.classList.toggle('hf-has-role',staff);
  if(!currentTaster){hfBellClose();hfInboxPaint(null);return;}
  hfInboxPaint(HF_INBOX.who===hfWho()?HF_INBOX.data:null);
  hfInbox(false);
}
function hfWho(){return currentTaster?(currentTaster.id==null?null:currentTaster.id):undefined;}

// ── THE STAFF PILL: one icon per role (Sebastian, 8 Oct) ──
// The key for an owner, the clipboard for a manager, the chef hat for the
// crew, and the eagle for Sebastian (the platform admin). The browser only
// knows that an account holds some role somewhere; which one comes from
// /api/my-access, asked once per page and kept for ten minutes in this tab.
// Until it answers, the pill says "Manager", as it did before. This only
// draws a picture: manager.html asks the server what the account may do.
function hfRoleWord(role){
  return ({platform:'Admin', owner:'Owner', manager:'Manager', crew:'Crew'})[role]||'Manager';
}
function hfRoleIcon(role){
  var st=' width="22" height="22" aria-hidden="true" focusable="false"';
  var line=' fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"';
  if(role==='platform')return hfEagle(27);
  var p={
    owner:'<circle cx="8" cy="15.5" r="4.2"/><path d="M11 12.5 20 3.5M16.5 7l2.5 2.5M14.2 9.3l2 2"/>',
    manager:'<rect x="5.5" y="4.5" width="13" height="16.5" rx="2"/><rect x="9" y="2.5" width="6" height="4" rx="1.2"/><path d="M9 13.2l2.2 2.2 4-4.4"/>',
    crew:'<path d="M7.5 17.5v-4a4 4 0 0 1-.8-7.6A4.5 4.5 0 0 1 12 3.2a4.5 4.5 0 0 1 5.3 2.7 4 4 0 0 1-.8 7.6v4z"/><path d="M7.5 20.5h9"/><path d="M10 13.8v3.7M14 13.8v3.7"/>'
  };
  return p[role]?'<svg viewBox="0 0 24 24"'+st+line+'>'+p[role]+'</svg>':'';
}
// Sebastian's eagle (8 Oct): a solid head facing right, drawn for him after
// the picture he sent — an original drawing, nobody's icon. The eye, the brow
// and the beak are cut out of the head with a mask, so it is one colour
// (currentColor) on any background. Each copy needs its own mask id.
function hfEagle(size){
  hfEagle.n=(hfEagle.n||0)+1;
  var id='hf-eagle-m'+hfEagle.n;
  var head='M40 26C50 24 62 23.5 80 24C92 25 101 29 105 36L104 39'
    +'C115 38 124 42 129 49C132 54 133 62 128 70C126 66 124 61 120 59.5C116 58.5 111 59 108 60L116 61.6L113 62.8L101 62.6'
    +'C96 66 93 72 93 80C93 92 100 102 106 110L111 117L103 116C103 122 101 127 99 131L86 123L64 117.5L40 116.8L29 116.5'
    +'Q18 118 9 116Q15 112 19 108C21 104 23 99 23 92Q13 90 8 82Q15 83 21 81C19 76 19 69 20 62Q12 60 8 52Q14 52 21 51'
    +'C22 46 25 41 31 37Q24 34 17 29Q28 26 40 26Z';
  var cut='<path d="M65.5 37.6C74 37 84 38 91.5 40.6" stroke="#000" stroke-width="2.6" stroke-linecap="round" fill="none"/>'
    +'<path d="M74 40.5C78.5 39.4 86 39.6 90.5 41.6C89.6 46.4 85.6 49.4 81.4 49.2C77.4 48.6 75 45 74 40.5Z" fill="#000"/>'
    +'<circle cx="82.6" cy="43.6" r="3.4" fill="#fff"/>'
    +'<path d="M89 42.2L102 41.8M102.2 42L102.2 50.5" stroke="#000" stroke-width="1.8" stroke-linecap="round" fill="none"/>'
    +'<path d="M103.4 49.2L103.4 52C96 54 88.4 56.6 80 57.8C87.4 55.2 95.4 51.6 103.4 49.2Z" fill="#000"/>'
    +'<path d="M80 58C90 57.6 100 57.5 109 58" stroke="#000" stroke-width="1.3" stroke-linecap="round" fill="none"/>'
    +'<circle cx="112.6" cy="44.2" r="1.4" fill="#000"/>';
  return '<svg class="hf-eagle" viewBox="6 13 128 128" width="'+size+'" height="'+size+'" aria-hidden="true" focusable="false">'
    +'<defs><mask id="'+id+'" maskUnits="userSpaceOnUse" x="0" y="0" width="160" height="160">'
    +'<rect x="0" y="0" width="160" height="160" fill="#fff"/>'+cut+'</mask></defs>'
    +'<path fill="currentColor" mask="url(#'+id+')" d="'+head+'"/></svg>';
}

// 'platform', 'owner', 'manager', 'crew', or '' while it is not known yet.
function hfStaffRole(){
  if(!currentTaster)return '';
  if(currentTaster.is_platform_admin)return 'platform';
  if(!currentTaster.is_restaurant_admin)return '';
  var who=currentTaster.id==null?null:currentTaster.id;
  try{
    var c=JSON.parse(sessionStorage.getItem('hf_role')||'null');
    if(c&&c.id===who&&Date.now()-c.at<600000)return c.role||'';
  }catch(e){}
  hfLoadRole(who);
  return '';
}
function hfLoadRole(who){
  if(hfLoadRole.asked==='#'+who||!currentSession)return;      // once per page for each account
  hfLoadRole.asked='#'+who;
  fetch('/api/my-access',{method:'POST',headers:{'Content-Type':'application/json','Authorization':'Bearer '+currentSession},body:'{}'})
    .then(function(res){return res.ok?res.json():null;})
    .then(function(d){
      if(!d||!Array.isArray(d.restaurants))return;
      var rank={crew:1, manager:2, owner:3, platform:4}, best='';
      d.restaurants.forEach(function(x){ if(rank[x.role]&&(!best||rank[x.role]>rank[best]))best=x.role; });
      if(!best&&!d.restaurants.length)best='none';   // r60: a role only at another restaurant: no role icon on this website
      try{sessionStorage.setItem('hf_role',JSON.stringify({id:who, role:best, at:Date.now()}));}catch(e){}
      // Redraw only for the same account that asked (a logout in between: nothing).
      if(best&&currentTaster&&(currentTaster.id==null?null:currentTaster.id)===who)updateNavBtn();
    })
    .catch(function(){});
}

// ── LIGHTER PICTURES (r23) ──
// Sebastian, 8 Oct: on a friend's older phone a dish photo took long to appear.
// The photos are PNG files of 1.7 to 2.3 MB. Vercel's image service (vercel.json,
// "images") sends each phone a WebP copy at the width it needs, a tenth of the
// weight or less. Only our own pictures (a plain file name) go through it; if
// it ever fails, hfImgBack() puts the original back (data-orig).
var HF_IMG_SIZES=[96,256,384,640,828,1080,1200];
function hfImgSrc(src,cssWidth){
  var s=String(src||'');
  if(!/^\/?(?:[a-z0-9-]+\/photos\/)?[A-Za-z0-9_-]+\.(png|jpe?g)$/.test(s))return s;   // lower-case endings only, as vercel.json allows (19 Nov: also a restaurant's own folder, havana/photos/…)
  var want=Math.ceil((Number(cssWidth)||420)*Math.min(window.devicePixelRatio||1,3)), w=HF_IMG_SIZES[HF_IMG_SIZES.length-1];
  for(var i=0;i<HF_IMG_SIZES.length;i++){if(HF_IMG_SIZES[i]>=want){w=HF_IMG_SIZES[i];break;}}
  return '/_vercel/image?url='+encodeURIComponent('/'+s.replace(/^\//,''))+'&w='+w+'&q=75';
}
// The width a dish photo is shown at, measured on the menu (r23): a phone or a
// tablet, or a computer's wider cave (1024 px and up).
function hfPhotoW(phone,computer){return (window.innerWidth||0)>=1024?computer:phone;}
function hfImgBack(img){
  var orig=img&&img.getAttribute('data-orig');
  if(!orig||img.getAttribute('src')===orig||img.getAttribute('data-tried')==='1')return false;
  img.setAttribute('data-tried','1');img.setAttribute('src',orig);
  return true;
}

// ── WHAT IS NEW: the bell's list and the role icon's count ──
// One small question to the server (action "inbox"), kept for 10 seconds in
// this tab so that walking from page to page does not ask again each time,
// and asked again every 15 seconds while the page is on screen, and at once
// when the page comes back on screen (r22: was every minute, kept 45 seconds;
// Sebastian, 8 Oct: "the messages are slow to arrive"). A page that has just
// shown the guest a conversation calls hfInboxSeen() so the bell clears. A
// page that wants to hear what is new defines window.hfOnInbox(data).
var HF_INBOX={data:null, at:0, tried:0, who:undefined, busy:false, again:false, timer:null, problem:null, keep:10000, every:15000};

// ── HOW OFTEN TO ASK (r22) ──
// Pages ask the server for news every few seconds while someone is using them.
// A page left open with nobody touching it slows down: after 2 minutes to
// every 10 seconds, after 10 to every 30, and after half an hour it stops
// asking (staff pages keep asking once a minute: a tablet at the host stand is
// read, not touched). A touch, a key, or coming back to the page wakes it at
// once. Every question also costs the rate-limit counter (Upstash) a few
// commands, so a forgotten tab must not ask all day.
var HF_SEEN_AT=Date.now();
function hfActive(){var was=Date.now()-HF_SEEN_AT;HF_SEEN_AT=Date.now();return was;}
function hfPace(fast,slowest){
  var idle=Date.now()-HF_SEEN_AT;
  if(idle<120000)return fast;
  if(idle<600000)return Math.max(fast,10000);
  if(idle<1800000)return Math.max(fast,30000);
  return slowest;
}
function hfStaffish(){return !!(currentTaster&&(currentTaster.is_platform_admin||currentTaster.is_restaurant_admin));}
function hfInbox(force){
  var who=hfWho();
  if(!currentSession||who===undefined)return;
  if(!force){
    if(HF_INBOX.who===who&&HF_INBOX.data&&Date.now()-HF_INBOX.at<HF_INBOX.keep)return;
    try{
      var c=JSON.parse(sessionStorage.getItem('hf_inbox')||'null');
      if(c&&c.id===who&&Date.now()-c.at<HF_INBOX.keep&&c.data){HF_INBOX.data=c.data;HF_INBOX.at=c.at;HF_INBOX.who=who;hfInboxPaint(c.data);return;}
    }catch(e){}
  }
  // A question is already on its way: a forced one (something was just read)
  // is asked again as soon as it comes back, and that older answer is not drawn.
  if(HF_INBOX.busy){if(force)HF_INBOX.again=true;return;}
  HF_INBOX.busy=true;HF_INBOX.tried=Date.now();
  var token=currentSession;
  var staff=!!(currentTaster&&(currentTaster.is_platform_admin||currentTaster.is_restaurant_admin));
  fetch('/api/reservations',{method:'POST',headers:{'Content-Type':'application/json','Authorization':'Bearer '+token},
        body:JSON.stringify({action:'inbox',staff:staff})})
    .then(function(res){
      // A session that has ended (they last for 30 days) says so in the bell
      // instead of "Looking…" for ever.
      if(res.status===401){HF_INBOX.problem='expired';return null;}
      if(!res.ok){HF_INBOX.problem='down';return null;}
      return res.json();
    })
    .then(function(d){
      if(!d){var pn=document.getElementById('hf-bell-panel');if(pn&&!pn.hidden&&currentSession===token)hfBellRender();return;}
      // Only for the account that asked: a log-out or another log-in meanwhile draws nothing.
      if(!Array.isArray(d.bell)||currentSession!==token||hfWho()!==who||HF_INBOX.again)return;
      HF_INBOX.problem=null;
      var data={bell:d.bell, staff:d.staff||null};
      HF_INBOX.data=data;HF_INBOX.at=Date.now();HF_INBOX.who=who;
      try{sessionStorage.setItem('hf_inbox',JSON.stringify({id:who, at:HF_INBOX.at, data:data}));}catch(e){}
      hfInboxPaint(data);
    })
    .catch(function(){HF_INBOX.problem='down';var pn=document.getElementById('hf-bell-panel');if(pn&&!pn.hidden)hfBellRender();})
    .then(function(){HF_INBOX.busy=false;if(HF_INBOX.again){HF_INBOX.again=false;hfInbox(true);}});
}
function hfInboxSeen(){
  try{sessionStorage.removeItem('hf_inbox');}catch(e){}
  HF_INBOX.at=0;
  hfInbox(true);
}
function hfCount(el,n){
  var b=el&&el.querySelector('.hf-count');
  if(!b)return;
  b.hidden=!n;
  b.textContent=n>99?'99+':String(n||'');
}
function hfInboxPaint(data){
  var bell=document.getElementById('hf-bell'), roleBtn=document.getElementById('hf-role');
  var answers=data&&Array.isArray(data.bell)?data.bell.reduce(function(n,b){return n+(Number(b.count)||0);},0):0;
  var waiting=data&&data.staff?Number(data.staff.unread)||0:0;
  if(bell){
    hfCount(bell,answers);
    bell.setAttribute('aria-label',answers?'Notifications: '+answers+' new':'Notifications');
  }
  if(roleBtn){
    hfCount(roleBtn,waiting);
    var role=roleBtn.getAttribute('data-role')||'';
    // Guest messages waiting: the icon opens the manager page on them.
    roleBtn.setAttribute('href',waiting?'/manager#messages':'/manager');
    roleBtn.setAttribute('aria-label','Manager page ('+hfRoleWord(role)+')'+(waiting?', '+waiting+' new guest message'+(waiting===1?'':'s'):''));
  }
  var panel=document.getElementById('hf-bell-panel');
  if(panel&&!panel.hidden)hfBellRender();
  if(data&&typeof window.hfOnInbox==='function'){try{window.hfOnInbox(data);}catch(e){}}
}


// ── r53: reviews the restaurant hid (migration 37) ──
// The public never reads a hidden review (the database refuses it from migration 37 on, and the pages ask for shown
// ones too, so a score never counts one). Its author still reads it, with the reason they were told. Before migration 37
// there is no hidden_at: the database says so once, and the pages ask as before.
var HF_HIDDEN_COL=true;
function hfHiddenGone(r){return !!r&&!r.ok&&r.status===400&&!!r.data&&/hidden_at/.test(String(r.data.message||''))&&/does not exist|could not find/i.test(String(r.data.message||''));}
// r53c: a review its author deleted (migration 38) is never read either (the database refuses it to the browser from
// migration 38 on; the pages ask without it too). Before migration 38 there is no deleted_at: asked once, then not.
var HF_DELETED_COL=true;
function hfDeletedGone(r){return !!r&&!r.ok&&r.status===400&&!!r.data&&/deleted_at/.test(String(r.data.message||''))&&/does not exist|could not find/i.test(String(r.data.message||''));}
async function hfKept(fetcher,path,extra){
  var sep=path.indexOf('?')>=0?'&':'?';
  if(HF_DELETED_COL){
    var r=await fetcher(path+sep+(extra?extra+'&':'')+'deleted_at=is.null');
    if(!hfDeletedGone(r))return r;
    HF_DELETED_COL=false;
  }
  return fetcher(extra?path+sep+extra:path);
}
// r54 (Sebastian, 15 Nov; migration 39): where moderation is on, a new review waits up to 48 hours before it appears
// (Approve shows it at once). The database never gives anyone a waiting review but its author; the pages leave the
// author's own waiting ones out of every score too (by this phone's clock, which only matters on the author's own screen),
// and show them to the author with "Waiting to appear". Before migration 39 there is no waiting_until: asked once, then not.
var HF_WAIT_COL=true;
function hfWaitGone(r){return !!r&&!r.ok&&r.status===400&&!!r.data&&/waiting_until|approved_at/.test(String(r.data.message||''))&&/does not exist|could not find/i.test(String(r.data.message||''));}
function hfNowIso(){return new Date().toISOString().slice(0,19)+'Z';}
function hfWaiting(r){return !!r&&!!r.waiting_until&&!r.approved_at&&!r.hidden_at&&new Date(r.waiting_until).getTime()>Date.now();}
// Out of the score and the counts: hidden by the restaurant, or still waiting.
function hfOut(r){return !!r&&(!!r.hidden_at||hfWaiting(r));}
async function hfShown(fetcher,path){
  if(HF_HIDDEN_COL){
    var r;
    if(HF_WAIT_COL){
      r=await hfKept(fetcher,path,'hidden_at=is.null&or=(waiting_until.is.null,approved_at.not.is.null,waiting_until.lte.'+hfNowIso()+')');
      if(!hfWaitGone(r)&&!hfHiddenGone(r))return r;
      if(hfWaitGone(r))HF_WAIT_COL=false;
    }
    r=await hfKept(fetcher,path,'hidden_at=is.null');
    if(!hfHiddenGone(r))return r;
    HF_HIDDEN_COL=false;
  }
  return hfKept(fetcher,path);
}
// The shown reviews, and this account's own even when hidden or waiting (so it can be told why). Someone else's waiting
// review never reaches the page (the database's rule); if one ever did, it is left out here too.
async function hfShownOrMine(fetcher,path){
  if(typeof currentTaster==='undefined'||!currentTaster||!currentTaster.id)return hfShown(fetcher,path);
  var me=Number(currentTaster.id),r;
  if(HF_HIDDEN_COL){
    r=await hfKept(fetcher,path,'or=(hidden_at.is.null,taster_id.eq.'+me+')');
    if(!hfHiddenGone(r))return hfMineOnlyWaiting(r,me);
    HF_HIDDEN_COL=false;
  }
  return hfMineOnlyWaiting(await hfKept(fetcher,path),me);
}
function hfMineOnlyWaiting(r,me){
  if(r&&r.ok&&Array.isArray(r.data))r.data=r.data.filter(function(x){return !hfWaiting(x)||Number(x.taster_id)===me;});
  return r;
}
// "Mon, Nov 16, 12:00 PM": when a waiting review appears at the latest (New York time, the restaurant's).
function hfWaitWhen(at){
  var t=new Date(at);if(!isFinite(t.getTime()))return '';
  return t.toLocaleString('en-US',{timeZone:'America/New_York',weekday:'short',month:'short',day:'numeric',hour:'numeric',minute:'2-digit'});
}
// The author's own review while it waits (My Tastings, the dish's reviews).
function hfWaitNote(r){
  return '<div class="hf-hidden-note hf-wait-note" data-waiting="1" onclick="event.stopPropagation()"><b>Waiting to appear.</b> Only you can see it for now. It will appear by <b>'
    +hfEsc(hfWaitWhen(r.waiting_until))+'</b> at the latest. \u00b7 <a href="/review-rules">Review rules</a></div>';
}
// Right after Post Review, when the review waits (Sebastian, 15 Nov 15:16: "you are right, I like your idea").
function hfReviewThanks(first,done){
  var o=document.createElement('div');o.className='hf-del-ov hf-thx-ov';o.setAttribute('role','dialog');o.setAttribute('aria-modal','true');o.setAttribute('aria-labelledby','hf-thx-h');
  o.innerHTML='<div class="hf-del-box hf-thx-box"><div class="hf-thx-ico" aria-hidden="true"><svg viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6L9 17l-5-5"/></svg></div>'
    +'<h3 id="hf-thx-h">Thank you'+(first?', '+hfEsc(first):'')+'!</h3>'
    +'<p>Every review is checked before it appears. Yours will appear <b>within 48 hours</b>.</p>'
    +'<p class="hf-thx-rules"><a href="/review-rules">Review rules</a></p>'
    +'<button type="button" class="hf-thx-ok">OK</button></div>';
  var close=function(){o.remove();document.removeEventListener('keydown',esc);if(typeof done==='function')done();};
  var esc=function(e){if(e.key==='Escape')close();};
  document.addEventListener('keydown',esc);
  o.addEventListener('click',function(e){if(e.target===o)close();});
  o.querySelector('.hf-thx-ok').onclick=close;
  document.body.appendChild(o);
  setTimeout(function(){var b=o.querySelector('.hf-thx-ok');if(b)b.focus();},30);
  return o;
}
// This account's hidden reviews: { id: {reason, team} } (the reason in the words the author was told).
var HF_MY_HIDDEN=null;
function hfMyHidden(force){
  if(HF_MY_HIDDEN&&!force)return HF_MY_HIDDEN;
  HF_MY_HIDDEN=(async function(){
    var out={};
    if(typeof currentSession==='undefined'||!currentSession)return out;
    try{
      var res=await fetch('/api/reservations',{method:'POST',headers:{'Content-Type':'application/json','Authorization':'Bearer '+currentSession},body:JSON.stringify({action:'mod_mine'})});
      var d=await res.json().catch(function(){return {};});
      (d.reviews||[]).forEach(function(x){out[x.id]=x;});
    }catch(e){}
    return out;
  })();
  return HF_MY_HIDDEN;
}
// The bell's "hid your review" notices are read once the author has seen them (My Tastings).
function hfHiddenSeen(){
  if(typeof currentSession==='undefined'||!currentSession)return;
  fetch('/api/reservations',{method:'POST',headers:{'Content-Type':'application/json','Authorization':'Bearer '+currentSession},body:JSON.stringify({action:'mod_seen'})})
    .then(function(){try{sessionStorage.removeItem('hf_inbox');}catch(e){}if(typeof hfInbox==='function')hfInbox(true);}).catch(function(){});
}
// What the author reads on their hidden review (the lawyer doc, Part 3). r53c (Sebastian, 10 Nov 00:37): no email
// here any more ("I want they go directly to the restaurant"): a button opens a conversation with the restaurant, like
// the other conversations (Seb's Analytics' email stays on the Review rules page). reviewId: the hidden review.
function hfPlaceName(){return typeof RESTAURANT_NAME!=='undefined'&&RESTAURANT_NAME?RESTAURANT_NAME:'the restaurant';}
function hfHiddenNote(why,restaurantId,reviewId){
  why=why||{};
  if(why.team)return '<div class="hf-hidden-note" data-hidden="team" onclick="event.stopPropagation()"><b>Only you can see this.</b> Ratings by a restaurant’s owners and managers are hidden automatically. <a href="/review-rules">Review rules</a></div>';
  var talk=HF_TALK_READY!==false&&Number(reviewId)>0;     // before migration 38 there is no conversation to open
  return '<div class="hf-hidden-note" data-hidden="1" onclick="event.stopPropagation()"><b>Only you can see this.</b> The restaurant hid your review (comment and stars). Reason: '+hfEsc(why.reason||'a reason in the review rules')+'. '
    +'Our review rules are based on the U.S. Federal Trade Commission (FTC) rule on consumer reviews. Think it\u2019s a mistake? '
    +(talk?'Message the restaurant.':'Tell the restaurant.')
    +' \u00b7 <a href="/review-rules">Review rules</a>'
    +(talk?hfTalkButton(reviewId,'Message '+hfPlaceName()):'')+'</div>'
    +(talk?'<div class="hf-talk" id="hf-talk-'+Number(reviewId)+'" hidden onclick="event.stopPropagation()"></div>':'');
}

// ── r53c: the author ⇄ the restaurant about a hidden review (api/_lib/reviewtalk.js, migration 38) ──
// The same kind of conversation as a table's: words, a photo or a PDF (a receipt), the restaurant's owner and the
// managers who moderate answer; the bell says when they did. Read every few seconds while it is open on the screen.
var HF_TALK_READY=null, HF_TALKS={}, HF_TALK={}, HF_TALK_LINKS={}, HF_TALK_PEND={}, HF_TALK_TIMER=null;
var HF_TASTE=null;   // r60: each review's dish and restaurant by name (another restaurant's dishes too)
var HF_EDIT_READY=null;   // r62: Edit is there (migration 45)
var HF_TALK_ICON='<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 12a8 8 0 0 1-11.6 7.1L4 20l1-4.6A8 8 0 1 1 21 12z"/></svg>';
var HF_TALK_CLIP='<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 11.5l-8.6 8.6a5 5 0 0 1-7.1-7.1l8.6-8.6a3.5 3.5 0 0 1 5 5l-8.6 8.6a2 2 0 0 1-2.8-2.8l7.9-7.9"/></svg>';
var HF_TALK_SEND='<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M22 2L11 13M22 2l-7 20-4-9-9-4 20-7z"/></svg>';
var HF_TRASH='<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M3 6h18M8 6V4h8v2M6 6l1 14h10l1-14"/></svg>';
function hfRv(body){
  if(typeof currentSession==='undefined'||!currentSession)return Promise.resolve({__status:401,error:'Please log in again.'});
  return fetch('/api/reservations',{method:'POST',headers:{'Content-Type':'application/json','Authorization':'Bearer '+currentSession},body:JSON.stringify(body)})
    .then(function(r){return r.json().catch(function(){return {};}).then(function(d){d.__status=r.status;return d;});},
          function(){return {__status:0,error:'Could not connect. Check the connection and try again.'};});
}
// Which of this account's reviews have a conversation (and how many answers wait). Also says whether migration 38 is in.
function hfTalksLoad(){
  return hfRv({action:'rvc_mine'}).then(function(d){
    if(d.__status===200){HF_TALK_READY=d.ready===true;HF_TALKS=d.threads||{};HF_TASTE=d.places||null;HF_EDIT_READY=d.editReady===true;}
    hfTalkMarks();
    return HF_TALKS;
  });
}
function hfTalkButton(reviewId,label){
  var t=HF_TALKS[reviewId],n=t&&t.unread?Number(t.unread):0;
  return '<button type="button" class="hf-talk-btn" data-talk="'+Number(reviewId)+'" data-label="'+hfEsc(label)+'" aria-expanded="false" onclick="event.stopPropagation();hfTalkToggle('+Number(reviewId)+')">'
    +HF_TALK_ICON+'<span>'+hfEsc(label)+'</span><b class="n"'+(n?'':' hidden')+'>'+n+'</b></button>';
}
function hfTalkMarks(){
  document.querySelectorAll('.hf-talk-btn[data-talk]').forEach(function(b){
    var t=HF_TALKS[b.dataset.talk],n=t&&t.unread?Number(t.unread):0,el=b.querySelector('.n');
    if(el){el.textContent=n;el.hidden=!n;}
  });
}
function hfTalkToggle(id,open){
  var box=document.getElementById('hf-talk-'+id),btn=document.querySelector('.hf-talk-btn[data-talk="'+id+'"]');
  if(!box)return;
  if(open===undefined)open=box.hidden;
  box.hidden=!open;
  if(btn){btn.setAttribute('aria-expanded',open?'true':'false');btn.classList.toggle('open',open);btn.querySelector('span').textContent=open?'Hide messages':btn.dataset.label;}
  if(!open)return;
  box.innerHTML='<div class="hf-talk-list"><p class="hf-talk-empty">Loading the messages…</p></div>'
    +'<p class="hf-talk-note" hidden></p><div class="hf-talk-pend" hidden></div>'
    +'<div class="hf-talk-form" hidden><button type="button" class="hf-talk-clip" aria-label="Attach a photo or a PDF" onclick="this.nextElementSibling.click()">'+HF_TALK_CLIP+'</button>'
    +'<input type="file" accept="image/*,application/pdf" hidden onchange="hfTalkPicked('+id+',this)">'
    +'<textarea class="hf-talk-input" rows="1" maxlength="1000" aria-label="Your message" placeholder="Write here…" oninput="this.style.height=\'auto\';this.style.height=Math.min(140,this.scrollHeight+2)+\'px\'"></textarea>'
    +'<button type="button" class="hf-talk-send" aria-label="Send" onclick="hfTalkSend('+id+')">'+HF_TALK_SEND+'</button></div>'
    +'<p class="hf-talk-err" role="alert" hidden></p><p class="hf-talk-foot"></p>';
  hfTalkLoad(id);
  if(!HF_TALK_TIMER)HF_TALK_TIMER=setInterval(function(){
    if(document.visibilityState!=='visible')return;
    document.querySelectorAll('.hf-talk:not([hidden])').forEach(function(b){
      var k=b.id.slice(8);if(b.offsetParent!==null&&!(HF_TALK[k]&&HF_TALK[k].asking))hfTalkLoad(Number(k));
    });
  },5000);
  setTimeout(function(){try{box.scrollIntoView({block:'nearest',behavior:'smooth'});}catch(e){}},60);
}
function hfTalkLoad(id){
  var c=HF_TALK[id]||(HF_TALK[id]={});
  c.asking=true;
  return hfRv({action:'rvc_list',reviewId:id}).then(function(d){
    c.asking=false;
    if(d.__status!==200){hfTalkErr(id,d.error||'Could not read the messages. Please try again.');return;}
    var before=HF_TALKS[id]&&HF_TALKS[id].unread;
    c.data=d;
    HF_TALKS[id]=Object.assign(HF_TALKS[id]||{},{unread:0,count:d.messages.length,open:d.state!=='closed'});
    hfTalkMarks();
    if(before){try{sessionStorage.removeItem('hf_inbox');}catch(e){}if(typeof hfInbox==='function')hfInbox(true);}
    hfTalkPaint(id);
  });
}
function hfTalkErr(id,msg){var b=document.getElementById('hf-talk-'+id),e=b&&b.querySelector('.hf-talk-err');if(e){e.textContent=msg||'';e.hidden=!msg;}}
function hfTalkPaint(id){
  var box=document.getElementById('hf-talk-'+id),c=HF_TALK[id];
  if(!box||!c||!c.data||!box.querySelector('.hf-talk-list'))return;
  var d=c.data,list=box.querySelector('.hf-talk-list');
  var atEnd=list.scrollHeight-list.scrollTop-list.clientHeight<40;
  list.innerHTML=d.messages.length?d.messages.map(function(m){
    var who=m.mine?'You':hfEsc(m.name)+(m.handle?' ('+hfEsc(m.handle)+')':'')+' \u00b7 '+hfEsc(m.place||'');
    return '<div class="hf-bub '+(m.mine?'me':'them')+'"><span class="hf-bub-who">'+who+' <i>\u00b7 '+hfEsc(m.label)+'</i></span>'
      +(m.file?hfTalkFile(m.file,m.mine?'you':m.name):'')+(m.body?'<span class="hf-bub-text">'+hfEsc(m.body)+'</span>':'')+'</div>';
  }).join(''):'<p class="hf-talk-empty">'+hfEsc(d.empty||'')+'</p>';
  var note=box.querySelector('.hf-talk-note');note.textContent=d.note||'';note.hidden=!d.note;
  box.querySelector('.hf-talk-form').hidden=!d.canWrite;
  box.querySelector('.hf-talk-foot').textContent=d.foot||'';
  if(atEnd)list.scrollTop=list.scrollHeight;
  hfTalkFiles(id);
}
function hfTalkFile(f,who){
  var l=HF_TALK_LINKS[f.id],url=l&&l.until>Date.now()?l.url:null;
  if(f.kind==='pdf')return '<a class="hf-talk-pdf" data-file="'+Number(f.id)+'"'+(url?' href="'+hfEsc(url)+'" target="_blank" rel="noopener"':'')+'><b>'+hfEsc(f.name)+'</b><small>PDF \u00b7 '+hfEsc(hfFileSize(f.size))+'</small></a>';
  return '<a class="hf-talk-photo" data-file="'+Number(f.id)+'"'+(url?' href="'+hfEsc(url)+'" target="_blank" rel="noopener"':'')+' aria-label="Photo from '+hfEsc(who)+' (opens full size)">'
    +(url?'<img src="'+hfEsc(url)+'" alt="Photo from '+hfEsc(who)+'">':'<span>Photo…</span>')+'</a>';
}
function hfTalkFiles(id){
  var c=HF_TALK[id];if(!c||!c.data)return;
  var need=c.data.messages.filter(function(m){var l=m.file&&HF_TALK_LINKS[m.file.id];return m.file&&!(l&&l.until>Date.now()+60000);}).map(function(m){return m.file.id;});
  if(!need.length||c.linking)return;
  c.linking=true;
  hfRv({action:'rvc_files',reviewId:id,fileIds:need}).then(function(d){
    c.linking=false;
    var until=Date.now()+((d.expiresIn||3600)-300)*1000;
    need.forEach(function(k){var u=d.links&&d.links[k];HF_TALK_LINKS[k]={url:u||null,until:u?until:Date.now()+120000};});
    hfTalkPaint(id);
  });
}
function hfTalkPicked(id,input){
  var file=input.files&&input.files[0];input.value='';
  if(!file)return;
  hfTalkErr(id,'');
  hfFilePrepare(file).then(function(prep){
    HF_TALK_PEND[id]=prep;
    var box=document.getElementById('hf-talk-'+id),p=box&&box.querySelector('.hf-talk-pend');
    if(p){p.hidden=false;p.innerHTML='<span class="t"><b>'+hfEsc(prep.name)+'</b><small>'+(prep.kind==='pdf'?'PDF':'Photo')+' \u00b7 '+hfEsc(hfFileSize(prep.size))+'</small></span>'
      +'<button type="button" class="x" aria-label="Remove" onclick="hfTalkUnpick('+id+')">\u00d7</button>';}
  },function(e){hfTalkErr(id,e.message);});
}
function hfTalkUnpick(id){delete HF_TALK_PEND[id];var b=document.getElementById('hf-talk-'+id),p=b&&b.querySelector('.hf-talk-pend');if(p){p.hidden=true;p.innerHTML='';}}
function hfTalkSend(id){
  var box=document.getElementById('hf-talk-'+id);if(!box)return;
  var input=box.querySelector('.hf-talk-input'),btn=box.querySelector('.hf-talk-send'),text=input.value.trim(),prep=HF_TALK_PEND[id];
  if(!text&&!prep){hfTalkErr(id,'Write your message first.');return;}
  btn.disabled=true;hfTalkErr(id,'');
  var withFile=prep?hfRv({action:'rvc_upload',reviewId:id,name:prep.name,mime:prep.mime,size:prep.size}).then(function(s){
    if(s.__status!==200)throw new Error(s.error||'The file could not be sent.');
    return hfFileUpload(s.uploadUrl,prep).then(function(){return s.file.id;});
  }):Promise.resolve(null);
  withFile.then(function(fileId){
    return hfRv({action:'rvc_send',reviewId:id,body:text,fileId:fileId}).then(function(d){
      if(d.__status!==200)throw new Error(d.error||'Your message was not sent. Please try again.');
      input.value='';input.style.height='';hfTalkUnpick(id);
      (HF_TALK[id]||(HF_TALK[id]={})).data=d;
      HF_TALKS[id]=Object.assign(HF_TALKS[id]||{},{count:d.messages.length,open:true});
      hfTalkPaint(id);
      var list=box.querySelector('.hf-talk-list');if(list)list.scrollTop=list.scrollHeight;
    });
  }).catch(function(e){hfTalkErr(id,e.message);}).then(function(){btn.disabled=false;});
}

// ── r53c: the author deletes their own review (a copy is kept for the record: the Terms and the Privacy Policy say so;
//    Sebastian, 10 Nov: the window doesn't repeat it) ──
// sum: { dish, img, score, date }. done(): what the page does after (draw the list again).
function hfReviewDelete(id,sum,done){
  sum=sum||{};
  var o=document.createElement('div');o.className='hf-del-ov';o.setAttribute('role','dialog');o.setAttribute('aria-modal','true');o.setAttribute('aria-label','Delete this review?');
  var stars='';for(var i=1;i<=5;i++)stars+=i<=Math.round(Number(sum.score)||0)?'\u2605':'\u2606';
  o.innerHTML='<div class="hf-del-box"><h3>Delete this review?</h3>'
    +'<div class="hf-del-sum">'+(sum.img?'<img src="'+hfEsc(sum.img)+'" alt="" onerror="this.remove()">':'')
    +'<div><b>'+hfEsc(sum.dish||'Your review')+'</b><span class="st">'+stars+'</span> '+(sum.score?Number(sum.score).toFixed(1)+' \u00b7 ':'')+hfEsc(sum.date||'')+'</div></div>'
    +'<p>It disappears from Fork\u2019s Rating and <b>stops counting</b> in the score. The restaurant\u2019s reply goes with it.</p>'
    +'<p class="q">You can rate this dish again whenever you like.</p>'
    +'<p class="hf-del-err" role="alert" hidden></p>'
    +'<div class="hf-del-btns"><button type="button" class="d">Delete</button><button type="button" class="k">Cancel</button></div></div>';
  var close=function(){o.remove();document.removeEventListener('keydown',esc);};
  var esc=function(e){if(e.key==='Escape')close();};
  document.addEventListener('keydown',esc);
  o.addEventListener('click',function(e){if(e.target===o)close();});
  o.querySelector('.k').onclick=close;
  o.querySelector('.d').onclick=function(){
    var b=this;b.disabled=true;b.textContent='Deleting…';
    hfRv({action:'my_review_delete',reviewId:id}).then(function(d){
      if(d.__status!==200){var e=o.querySelector('.hf-del-err');e.textContent=d.error||'Could not delete it. Please try again.';e.hidden=false;b.disabled=false;b.textContent='Delete';return;}
      close();
      if(typeof showToast==='function')showToast('Your review was deleted.');
      if(typeof done==='function')done(id);
    });
  };
  document.body.appendChild(o);
  setTimeout(function(){o.querySelector('.k').focus();},30);
}
function hfDeleteButton(id,sumJson){
  return '<div class="hf-del-row"><button type="button" class="hf-del-btn" data-del="'+Number(id)+'" onclick="event.stopPropagation();hfReviewDelete('+Number(id)+','+hfEsc(sumJson)+',typeof hfAfterDelete===\'function\'?hfAfterDelete:null)">'+HF_TRASH+'Delete</button></div>';
}

// The bell's list: "Ana · The Hungry Fork answered you", the table, when.
// Each one opens that conversation in My Reservations.
function hfBellRender(){
  var panel=document.getElementById('hf-bell-panel');
  if(!panel)return;
  var list=HF_INBOX.who===hfWho()&&HF_INBOX.data?HF_INBOX.data.bell:null;
  if(!list){
    panel.innerHTML='<div class="hf-bell-head">Notifications</div><div class="hf-bell-empty">'
      +(HF_INBOX.problem==='expired'?'Your session has ended. Log out and in again to see what is new.'
        :HF_INBOX.problem==='down'?'Could not check right now. Try again in a moment.':'Looking…')+'</div>';
    return;
  }
  if(!list.length){
    panel.innerHTML='<div class="hf-bell-head">Notifications</div>'
      +'<div class="hf-bell-empty">Nothing new. When a restaurant writes to you, it shows here.</div>';
    return;
  }
  panel.innerHTML='<div class="hf-bell-head">Notifications</div>'+list.map(function(b){
    // r53c: the restaurant answered about a hidden review (opens My Tastings on that conversation)
    if(b.reviewTalk)return '<a class="hf-bell-item" data-talk="'+Number(b.reviewTalk)+'" href="/?tastings=1&talk='+Number(b.reviewTalk)+'">'
      +'<b>'+hfEsc(b.who)+' \u00b7 '+hfEsc(b.restaurant)+' answered about your review</b>'
      +'<span>'+hfEsc(b.dish)+'</span>'
      +'<small>'+hfEsc(b.label||'')+(b.count>1?' \u00b7 '+Number(b.count)+' messages':'')+'</small>'
      +'</a>';
    // r53: the restaurant hid one of this account's reviews, or shows it again (opens My Tastings)
    if(b.reviewNotice)return '<a class="hf-bell-item" data-notice="'+Number(b.reviewNotice)+'" href="/?tastings=1">'
      +'<b>'+hfEsc(b.restaurant)+(b.kind==='hidden'?' hid your review':' shows your review again')+'</b>'
      +'<span>'+hfEsc(b.dish)+(b.kind==='hidden'&&b.reason?' · Reason: '+hfEsc(b.reason):'')+'</span>'
      +'<small>'+hfEsc(b.label||'')+'</small>'
      +'</a>';
    // r30: the restaurant wrote about a big-party request
    if(b.requestId)return '<a class="hf-bell-item" href="/reservations#req='+Number(b.requestId)+'">'
      +'<b>'+hfEsc(b.who)+(b.handle?' ('+hfEsc(b.handle)+')':'')+' · '+hfEsc(b.restaurant)+' wrote about your request</b>'
      +'<span>Your request: '+hfEsc(b.table)+'</span>'
      +'<small>'+hfEsc(b.label)+(b.count>1?' · '+Number(b.count)+' messages':'')+'</small>'
      +'</a>';
    // r42: the restaurant may write first (started): "wrote to you" instead of "answered you"
    return '<a class="hf-bell-item" href="/reservations#chat='+Number(b.reservationId)+'">'
      +'<b>'+hfEsc(b.who)+(b.handle?' ('+hfEsc(b.handle)+')':'')+' · '+hfEsc(b.restaurant)+(b.started?' wrote to you':' answered you')+'</b>'
      +'<span>Your table: '+hfEsc(b.table)+'</span>'
      +'<small>'+hfEsc(b.label)+(b.count>1?' · '+Number(b.count)+' messages':'')+'</small>'
      +'</a>';
  }).join('');
}
function hfBellOpen(){
  var panel=document.getElementById('hf-bell-panel'), bell=document.getElementById('hf-bell');
  if(!panel||!bell)return;
  closeCornerMenu();
  panel.hidden=false;
  bell.setAttribute('aria-expanded','true');
  hfBellRender();
  hfInbox(true);
}
function hfBellClose(){
  var panel=document.getElementById('hf-bell-panel'), bell=document.getElementById('hf-bell');
  if(panel)panel.hidden=true;
  if(bell)bell.setAttribute('aria-expanded','false');
}
// Back on screen (another app, another tab, the phone unlocked): ask now
// unless the answer is only a few seconds old.
function hfInboxWake(){if(document.visibilityState==='visible'&&!HF_INBOX.busy&&Date.now()-HF_INBOX.at>4000)hfInbox(true);}
// Coming back to the page is someone using it; so is a touch or a key after a
// quiet minute, and then the page (window.hfOnWake) and the bell catch up now.
document.addEventListener('visibilitychange',function(){if(document.visibilityState==='visible')hfActive();});
['pointerdown','keydown','touchstart','wheel'].forEach(function(t){
  document.addEventListener(t,function(){
    if(hfActive()<60000)return;
    hfInboxWake();
    if(typeof window.hfOnWake==='function'){try{window.hfOnWake();}catch(e){}}
  },{passive:true,capture:true});
});
document.addEventListener('visibilitychange',hfInboxWake);
window.addEventListener('focus',hfInboxWake);
window.addEventListener('pageshow',function(e){if(e.persisted)hfInboxWake();});
HF_INBOX.timer=setInterval(function(){
  if(document.visibilityState!=='visible')return;
  if(Date.now()-Math.max(HF_INBOX.at,HF_INBOX.tried)<hfPace(HF_INBOX.every,hfStaffish()?60000:Infinity)-500)return;
  hfInbox(false);
},1000);

// One delegated listener rather than inline onclick, because the pills are
// rebuilt from scratch on every login state change.
document.addEventListener('click',function(e){
  const t=e.target;
  if(!t||!t.closest)return;
  const item=t.closest('.hf-corner-item[data-act]');
  if(item){
    closeCornerMenu();
    const act=item.getAttribute('data-act');
    if(act==='login')openTasterModal();
    // r36: My Tastings lives on the menu: from a page without it, the menu opens it (and closing it comes back here)
    else if(act==='tastings'){if(typeof openMyTastings==='function')openMyTastings();else location.href='/menu?open=tastings';}
    else if(act==='visits'){if(typeof openMyVisits==='function')openMyVisits();}
    else if(act==='logout'){if(confirm('Log out?'))logout();}
    else if(act==='me')openMyInfo();
    return;
  }
  if(t.closest('#hf-corner-toggle')){toggleCornerMenu();return;}
  if(t.closest('#hf-login')){closeCornerMenu();hfBellClose();openTasterModal();return;}                     // 24 Nov: the chef
  if(t.closest('#hf-checkin')){closeCornerMenu();hfBellClose();if(typeof openMyVisits==='function')openMyVisits(true);return;}   // 24 Nov: Check In
  if(t.closest('#hf-bell')){var p=document.getElementById('hf-bell-panel');if(p&&p.hidden)hfBellOpen();else hfBellClose();return;}
  var bellItem=t.closest('.hf-bell-item');
  if(bellItem){
    hfBellClose();
    // Already on that address: the page will not hear a change, so open it here.
    var m=/#chat=(\d+)$/.exec(bellItem.getAttribute('href')||''), q=/#req=(\d+)$/.exec(bellItem.getAttribute('href')||'');
    if(m&&/^\/reservations(\.html)?$/.test(location.pathname)&&location.hash==='#chat='+m[1]&&typeof openMine==='function'){e.preventDefault();openMine(Number(m[1]));}
    if(q&&/^\/reservations(\.html)?$/.test(location.pathname)&&location.hash==='#req='+q[1]&&typeof openMine==='function'){e.preventDefault();openMine('r'+Number(q[1]));}
    return;
  }
  if(!t.closest('#hf-bell-panel'))hfBellClose();
  if(!t.closest('#hf-corner'))closeCornerMenu();
});
document.addEventListener('keydown',function(e){if(e.key==='Escape'){closeCornerMenu();hfBellClose();if(typeof closeMyVisits==='function')closeMyVisits();}});

(function(){
  const host=document.createElement('div');
  host.innerHTML=HF_CORNER_HTML;
  while(host.firstChild)document.body.appendChild(host.firstChild);
  updateNavBtn(); // draws the logged-out state; loadSession() redraws if there is a session
})();

// ── TASTER MODAL ──
function openTasterModal(){document.getElementById('taster-modal').classList.add('open');goTStep(currentTaster?99:0);}
function closeTasterModal(){document.getElementById('taster-modal').classList.remove('open');}
function goTStep(n){document.querySelectorAll('.t-step').forEach(s=>s.classList.remove('active'));document.getElementById('t-step-'+n)?.classList.add('active');if(n===10)tsMount('signup','ts-signup');if(n===20)tsMount('reset','ts-reset');}

// ── POPULATE YEAR DROPDOWN ──
(function(){
  const sel=document.getElementById('signup-dob-year');
  if(!sel)return;
  const yr=new Date().getFullYear();
  for(let y=yr-10;y>=1920;y--){const o=document.createElement('option');o.value=y;o.textContent=y;sel.appendChild(o);}
})();

// ── VALIDATE STEP 12 ──
function validateStep12(){
  const first=document.getElementById('signup-first').value.trim();
  const last=document.getElementById('signup-last').value.trim();
  const month=document.getElementById('signup-dob-month').value;
  const day=document.getElementById('signup-dob-day').value;
  const year=document.getElementById('signup-dob-year').value;
  const gender=document.getElementById('signup-gender').value;
  const err=document.getElementById('signup-info-err');
  if(!first){err.textContent='Please enter your first name.';err.style.display='block';return;}
  if(!last){err.textContent='Please enter your last name.';err.style.display='block';return;}
  if(!month||!day||!year){err.textContent='Please select your complete date of birth.';err.style.display='block';return;}
  if(!gender){err.textContent='Please select your gender.';err.style.display='block';return;}
  err.style.display='none';
  goTStep(13);
}

// ── FORMAT PHONE ──
function formatPhone(phone){
  phone=phone.replace(/\D/g,'');
  if(phone.length===10)return'+1'+phone;
  if(phone.length===11&&phone.startsWith('1'))return'+'+phone;
  if(!phone.startsWith('+'))return'+'+phone;
  return phone;
}

// ── LOGIN ──
async function doLogin(){
  const phone=formatPhone(document.getElementById('login-phone').value.trim());
  const pin=document.getElementById('login-pin').value.trim();
  const err=document.getElementById('login-err');
  err.style.display='none';
  if(!phone||!pin){err.textContent='Please enter your phone and PIN.';err.style.display='block';return;}
  if(!hfPhoneFull('login-phone')){err.textContent='Please type the 10 digits of your phone number.';err.style.display='block';return;}
  const btn=document.querySelector('#t-step-1 .t-btn');
  btn.disabled=true;btn.textContent='Logging in…';
  try{
    // r43: the device key this browser keeps for this phone number (a staff account's trusted device)
    const key=hfDeviceKey(phone);
    const res=await fetch('/api/login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({phone,pin,devices:key?[key]:[],app:hfIsApp(),restaurantId:(window.HF_SITE&&HF_SITE.id)||1})});
    const d=await res.json();
    if(res.ok&&d.success){
      saveSession(d.taster,d.session);
      document.getElementById('t-welcome-msg').textContent='Welcome back, '+d.taster.first_name+(d.taster.username?' ('+d.taster.username+')':'')+'!';
      goTStep(99);
    }else if(res.ok&&d.needDevice){
      // r43: a staff account on a new phone or computer: the code from the text message first
      pendingDevice={challenge:d.challenge,phone:phone};
      document.getElementById('dev-sent-to').textContent='This account works for a restaurant, so a new phone or computer needs a code. We sent a 4-digit code by text message to '+(d.phoneHint||'your phone')+'.';
      document.getElementById('dev-otp').value='';
      document.getElementById('dev-otp-err').style.display='none';
      goTStep(30);
      setTimeout(function(){try{document.getElementById('dev-otp').focus();}catch(e){}},60);
    }else{
      err.textContent=d.error||'Invalid phone or PIN. Please try again.';
      err.style.display='block';
    }
  }catch(e){err.textContent='Connection error. Please try again.';err.style.display='block';}
  btn.disabled=false;btn.textContent='Log In';
}

// ── r43: TRUSTED DEVICES (accounts with a role at a restaurant) ──
// A staff account logs in on a trusted device only: the first time on a phone or
// computer, a code goes by text message, and the server gives this browser a key
// for that phone number (kept here, in hf_devices; the server keeps only its
// SHA-256). Logging out keeps the key: the device stays trusted for its 60 days,
// and the PIN is still asked every time. Guests never see any of this.
let pendingDevice=null;      // {challenge, phone} between the PIN and the code
function hfIsApp(){try{return window.matchMedia('(display-mode: standalone)').matches||navigator.standalone===true;}catch(e){return false;}}
function hfDeviceKeys(){try{const o=JSON.parse(localStorage.getItem('hf_devices')||'{}');return o&&typeof o==='object'&&!Array.isArray(o)?o:{};}catch(e){return {};}}
function hfDeviceKey(phone){const k=hfDeviceKeys()[phone];return typeof k==='string'&&/^[A-Za-z0-9_-]{43}$/.test(k)?k:null;}
function hfKeepDevice(phone,key){
  try{
    const o=hfDeviceKeys();delete o[phone];o[phone]=key;
    const names=Object.keys(o);while(names.length>5)delete o[names.shift()];    // a few accounts at most on one device
    localStorage.setItem('hf_devices',JSON.stringify(o));
  }catch(e){}
}
async function confirmDevice(){
  const box=document.getElementById('dev-otp'),err=document.getElementById('dev-otp-err');
  const code=(box.value||'').replace(/\D/g,'');
  err.style.display='none';
  if(!pendingDevice){goTStep(1);return;}
  if(code.length!==4){err.textContent='Enter the 4-digit code.';err.style.display='block';return;}
  const btn=document.getElementById('dev-otp-btn');
  btn.disabled=true;btn.textContent='Checking…';
  try{
    const res=await fetch('/api/login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({action:'device',challenge:pendingDevice.challenge,code:code,app:hfIsApp(),restaurantId:(window.HF_SITE&&HF_SITE.id)||1})});
    const d=await res.json();
    if(res.ok&&d.success){
      if(d.device&&d.device.key)hfKeepDevice(pendingDevice.phone,d.device.key);
      pendingDevice=null;
      saveSession(d.taster,d.session);
      document.getElementById('t-welcome-msg').textContent='Welcome back, '+d.taster.first_name+(d.taster.username?' ('+d.taster.username+')':'')+'!';
      goTStep(99);
    }else if(d.reason==='challenge'){
      pendingDevice=null;
      goTStep(1);
      const le=document.getElementById('login-err');le.textContent=d.error||'Please log in again.';le.style.display='block';
    }else{err.textContent=d.error||'That code did not work. Please try again.';err.style.display='block';}
  }catch(e){err.textContent='Connection error. Please try again.';err.style.display='block';}
  btn.disabled=false;btn.textContent='Confirm';
}
async function resendDeviceCode(){
  const err=document.getElementById('dev-otp-err');
  err.style.display='none';
  if(!pendingDevice){goTStep(1);return;}
  try{
    const res=await fetch('/api/login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({action:'device_resend',challenge:pendingDevice.challenge})});
    const d=await res.json();
    if(res.ok&&d.success){const st=document.getElementById('dev-sent-to');if(st)st.textContent='We sent a new 4-digit code by text message to '+(d.phoneHint||'your phone')+'. Type the newest one.';document.getElementById('dev-otp').value='';}
    else if(d.reason==='challenge'){pendingDevice=null;goTStep(1);const le=document.getElementById('login-err');le.textContent=d.error||'Please log in again.';le.style.display='block';}
    else{err.textContent=d.error||'Could not send a new code.';err.style.display='block';}
  }catch(e){err.textContent='Connection error. Please try again.';err.style.display='block';}
}

// ── TURNSTILE ──
// The widgets live inside .t-step containers, which are display:none until
// their step is active. Turnstile cannot run a challenge inside a hidden
// element, so each widget is rendered explicitly the first time its step is
// shown, and reset every time it is shown again — a token is single-use and
// expires after about five minutes, so a second send always needs a fresh one.
const TURNSTILE_SITEKEY='0x4AAAAAAElNixquFc4Pc3RM';
const tsWidgets={};
const tsTokens={signup:null,reset:null};
function tsMount(flow,containerId){
  if(typeof turnstile==='undefined'||!turnstile.render){setTimeout(()=>tsMount(flow,containerId),200);return;}
  if(tsWidgets[flow]!==undefined){tsRefresh(flow);return;}
  tsTokens[flow]=null;
  tsWidgets[flow]=turnstile.render('#'+containerId,{
    sitekey:TURNSTILE_SITEKEY,
    theme:'light',
    callback:function(t){tsTokens[flow]=t;},
    'expired-callback':function(){tsTokens[flow]=null;},
    'error-callback':function(){tsTokens[flow]=null;}
  });
}
// Called after every send attempt: the server consumes the token whether the
// send succeeded or not, so the widget must hand out a new one.
function tsRefresh(flow){
  tsTokens[flow]=null;
  if(tsWidgets[flow]!==undefined&&typeof turnstile!=='undefined'){turnstile.reset(tsWidgets[flow]);}
}

// ── FORGOT PIN ──
let pendingResetTicket=null;
async function sendResetOtp(){
  const phone=document.getElementById('reset-phone').value.trim();
  const err=document.getElementById('reset-phone-err');
  err.style.display='none';
  if(!phone){err.textContent='Please enter your phone number.';err.style.display='block';return;}
  if(!hfPhoneFull('reset-phone')){err.textContent='Please type the 10 digits of your phone number.';err.style.display='block';return;}
  if(!tsTokens.reset){err.textContent='Please complete the verification check above.';err.style.display='block';return;}
  if(!tasterPhoneAgreed('reset',phone,err))return;
  const btn=document.getElementById('reset-send-btn');
  btn.disabled=true;btn.textContent='Sending…';
  try{
    const res=await fetch('/api/send-otp',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({phone,purpose:'reset',turnstileToken:tsTokens.reset})});
    const d=await res.json();
    if(d.success){document.getElementById('reset-sent-to').textContent='We sent a 4-digit code to '+phone+'.';goTStep(21);}
    else{err.textContent=d.error||'Could not send code.';err.style.display='block';}
  }catch(e){err.textContent='Network error. Please try again.';err.style.display='block';}
  tsRefresh('reset');
  btn.disabled=false;btn.textContent='Send Code';
}
async function verifyResetOtp(){
  const phone=document.getElementById('reset-phone').value.trim();
  const code=document.getElementById('reset-otp').value.trim();
  const err=document.getElementById('reset-otp-err');
  err.style.display='none';
  if(code.length!==4){err.textContent='Enter the 4-digit code.';err.style.display='block';return;}
  const btn=document.querySelector('#t-step-21 .t-btn');
  btn.disabled=true;btn.textContent='Verifying…';
  try{
    const res=await fetch('/api/verify-otp',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({phone,code,purpose:'reset'})});
    const d=await res.json();
    if(d.success){pendingResetTicket=d.verificationTicket;goTStep(22);}
    else{err.textContent=d.error||'Invalid code.';err.style.display='block';}
  }catch(e){err.textContent='Network error.';err.style.display='block';}
  btn.disabled=false;btn.textContent='Verify';
}
async function doResetPin(){
  const pin=document.getElementById('reset-pin').value.trim();
  const pin2=document.getElementById('reset-pin2').value.trim();
  const err=document.getElementById('reset-pin-err');
  err.style.display='none';
  if(pin.length!==6||pin!==pin2){err.textContent='PINs must be 6 digits and match.';err.style.display='block';return;}
  if(!pendingResetTicket){err.textContent='Verification expired. Please verify your phone again.';err.style.display='block';return;}
  const phone=formatPhone(document.getElementById('reset-phone').value.trim());
  const btn=document.querySelector('#t-step-22 .t-btn');
  btn.disabled=true;btn.textContent='Saving…';
  try{
    const res=await fetch('/api/reset-pin',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({verificationTicket:pendingResetTicket,phone_number:phone,pin,app:hfIsApp()})});
    const d=await res.json();
    if(res.ok&&d.success){
      pendingResetTicket=null;
      if(d.device&&d.device.key)hfKeepDevice(phone,d.device.key);   // r43: a staff account: this device is trusted
      saveSession(d.taster,d.session);
      document.getElementById('t-welcome-msg').textContent='Welcome back, '+d.taster.first_name+(d.taster.username?' ('+d.taster.username+')':'')+'!';
      goTStep(99);
    }else{err.textContent=d.error||'Could not reset PIN.';err.style.display='block';}
  }catch(e){err.textContent='Network error. Please try again.';err.style.display='block';}
  btn.disabled=false;btn.textContent='Save New PIN';
}

// ── SIGNUP OTP ──
async function sendSignupOtp(){
  const phone=document.getElementById('signup-phone').value.trim();
  const err=document.getElementById('signup-phone-err');
  err.style.display='none';
  if(!phone){err.textContent='Please enter a phone number.';err.style.display='block';return;}
  if(!hfPhoneFull('signup-phone')){err.textContent='Please type the 10 digits of your phone number.';err.style.display='block';return;}
  if(!tsTokens.signup){err.textContent='Please complete the verification check above.';err.style.display='block';return;}
  if(!tasterPhoneAgreed('signup',phone,err))return;
  const btn=document.getElementById('signup-send-btn');
  btn.disabled=true;btn.textContent='Sending…';
  try{
    const res=await fetch('/api/send-otp',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({phone,turnstileToken:tsTokens.signup})});
    const d=await res.json();
    if(d.success){document.getElementById('signup-sent-to').textContent='We sent a 4-digit code to '+phone+'.';goTStep(11);}
    else if(d.code==='ALREADY_REGISTERED'){
      err.innerHTML='This phone number already has an account. <a onclick="hfPhoneSet(\'login-phone\',\''+hfPhoneShape(hfPhoneTen(phone))+'\');goTStep(1);" style="text-decoration:underline;cursor:pointer;">Log in instead</a>';
      err.style.display='block';
    }
    else{err.textContent=d.error||'Could not send code. Check the number.';err.style.display='block';}
  }catch(e){err.textContent='Network error. Please try again.';err.style.display='block';}
  tsRefresh('signup');
  btn.disabled=false;btn.textContent='Send Code';
}
async function verifySignupOtp(){
  const phone=document.getElementById('signup-phone').value.trim();
  const code=document.getElementById('signup-otp').value.trim();
  const err=document.getElementById('signup-otp-err');
  err.style.display='none';
  if(code.length!==4){err.textContent='Enter the 4-digit code.';err.style.display='block';return;}
  const btn=document.querySelector('#t-step-11 .t-btn');
  btn.disabled=true;btn.textContent='Verifying…';
  try{
    const res=await fetch('/api/verify-otp',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({phone,code})});
    const d=await res.json();
    if(d.success){pendingVerificationTicket=d.verificationTicket;goTStep(12);}
    else{err.textContent=d.error||'Invalid code.';err.style.display='block';}
  }catch(e){err.textContent='Network error.';err.style.display='block';}
  btn.disabled=false;btn.textContent='Verify';
}

// ── SIGNUP ACCOUNT ──
async function doSignup(){
  const first=document.getElementById('signup-first').value.trim();
  const last=document.getElementById('signup-last').value.trim();
  const month=document.getElementById('signup-dob-month').value;
  const day=document.getElementById('signup-dob-day').value.padStart(2,'0');
  const year=document.getElementById('signup-dob-year').value;
  const dob=year+'-'+month+'-'+day;
  const gender=document.getElementById('signup-gender').value;
  const pin=document.getElementById('signup-pin').value.trim();
  const pin2=document.getElementById('signup-pin2').value.trim();
  const privacy=document.getElementById('signup-privacy').checked;
  const promos=document.getElementById('signup-promos').checked;
  const err=document.getElementById('signup-pin-err');
  err.style.display='none';
  if(!first||!last||!dob||!gender){err.textContent='Please fill in all profile fields (step 2).';err.style.display='block';return;}
  if(pin.length!==6||pin!==pin2){err.textContent='PINs must be 6 digits and match.';err.style.display='block';return;}
  if(!privacy){err.textContent='Please accept the Privacy Policy to continue.';err.style.display='block';return;}
  if(!pendingVerificationTicket){err.textContent='Verification expired. Please verify your phone again.';err.style.display='block';return;}
  const phone=formatPhone(document.getElementById('signup-phone').value.trim());
  const btn=document.querySelector('#t-step-13 .t-btn');
  btn.disabled=true;btn.textContent='Creating account…';
  try{
    const res=await fetch('/api/complete-signup',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({
      verificationTicket:pendingVerificationTicket,
      first_name:first,last_name:last,date_of_birth:dob,gender,phone_number:phone,pin,
      privacy_accepted:true,promotions_accepted:promos
    })});
    const d=await res.json();
    if(res.ok&&d.success){
      pendingVerificationTicket=null;
      saveSession(d.taster,d.session);
      document.getElementById('t-welcome-msg').textContent='Welcome, '+first+(d.taster&&d.taster.username?' ('+d.taster.username+')':'')+'! 🍴';
      goTStep(99);
    }else{
      err.textContent=d.error||'Could not create account. Please try again.';
      err.style.display='block';
    }
  }catch(e){err.textContent='Network error. Please try again.';err.style.display='block';}
  btn.disabled=false;btn.textContent='Create My Account 🍴';
}

// ── MY VISITS: the check-in QR and the two calendars ────────────────────────
//
// The customer shows a QR. A member of staff points their own phone's camera
// at it, the link opens, and they press Confirm. That is the whole system, and
// the direction matters: a code printed on the table could be photographed and
// used from home, but nobody can fake a waiter standing there pressing a
// button.
//
// Nothing here draws the QR. The server does that and sends back a finished
// picture, so there is no QR library in the browser, no request to a QR
// website, and no third party that gets told a customer is at dinner.

var HF_VISITS_HTML =
  '<div class="hf-v-overlay" id="hf-v-overlay" onclick="if(event.target===this)closeMyVisits()">'
+   '<div class="hf-v-box">'
+     '<div class="hf-v-header">'
+       '<h3>My Visits</h3>'
+       '<button class="t-close" onclick="closeMyVisits()" aria-label="Close">&#10005;</button>'
+     '</div>'
+     '<div class="hf-v-body" data-keep>'
+       '<div class="hf-v-checkin" id="hf-v-checkin"></div>'
+       '<div id="hf-v-loyalty"></div>'
+       '<div id="hf-v-calendar"></div>'
+     '</div>'
+   '</div>'
+ '</div>';

var HFV = {
  visits: [], places: [], today: '', place: 'all',
  year: 0, month: 0,           // the month on screen
  expiry: 0, refreshes: 0,
  tick: null, loaded: false,
  showing: null,               // r31: the prize or invite whose QR is on screen
  loyalty: null,               // r31: what /api/checkins (loyalty) said
  ticketId: null, poll: null, asking: false   // r32: "has the waiter confirmed it yet?"
};

function openMyVisits(checkIn){
  if(!currentTaster){openTasterModal();return;}
  const o=document.getElementById('hf-v-overlay');
  if(!o)return;
  o.classList.add('open');
  hfvShowIdle();
  if(checkIn===true)hfvRequestCode();      // 24 Nov: the Check In badge: straight to the code for the waiter
  hfvLoadLoyalty();
  hfvLoadCalendar();
}
function closeMyVisits(){
  const o=document.getElementById('hf-v-overlay');
  if(o)o.classList.remove('open');
  hfvStop();
}
// Every timer this screen starts is stopped here. A countdown left running
// behind a closed dialog would keep asking the server for codes nobody can see.
function hfvStop(){
  if(HFV.tick){clearInterval(HFV.tick);HFV.tick=null;}
  if(HFV.poll){clearInterval(HFV.poll);HFV.poll=null;}
  HFV.expiry=0;HFV.refreshes=0;HFV.ticketId=null;HFV.asking=false;
}

function hfvApi(path, body){
  return fetch(path,{
    method:'POST',
    headers:{'Content-Type':'application/json','Authorization':'Bearer '+currentSession},
    body:JSON.stringify(body||{})
  }).then(function(res){
    return res.text().then(function(text){
      var data=null;
      try{data=text?JSON.parse(text):null;}catch(e){}
      if(data===null&&!res.ok){
        throw new Error('The server returned '+res.status+' instead of data.');
      }
      if(!res.ok)throw new Error((data&&data.error)||'Something went wrong.');
      return data||{};
    });
  });
}

// ── The check-in code ──
function hfvShowIdle(){
  hfvStop();
  HFV.showing=null;
  const box=document.getElementById('hf-v-checkin');
  if(!box)return;
  box.innerHTML=
    '<button class="t-btn" id="hf-v-go" onclick="hfvRequestCode()">Check In</button>'
  + '<div class="hf-v-qr-msg" style="margin-top:.75rem;">Tap this at the restaurant, then show the code to your waiter.</div>';
}

function hfvRequestCode(){
  const box=document.getElementById('hf-v-checkin');
  if(!box)return;
  // r31: the same ticket, for a prize or a saved invite (HFV.showing).
  const sh=HFV.showing;
  box.innerHTML='<div class="hf-v-qr-msg">Making your code…</div>';
  var siteRid=(window.HF_SITE&&HF_SITE.id)||1;   // 24 Nov: the code wears this site's look (Havana: yellow frame, palm)
  hfvApi('/api/checkins',sh?{action:'show_reward',rewardId:sh.rewardId,passId:sh.passId,restaurantId:siteRid}:{action:'token',restaurantId:siteRid}).then(function(d){
    // The SVG comes from our own server, but it goes into innerHTML, so it is
    // still checked for being what it claims to be before it gets there.
    const svg=(typeof d.svg==='string'&&d.svg.trim().slice(0,4)==='<svg')?d.svg:'';
    if(!svg)throw new Error('Could not draw your code.');
    HFV.expiry=new Date(d.expiresAt).getTime();
    // r32: while the QR is up, ask every 3 seconds whether the waiter has
    // confirmed it, so the guest sees the result (their Lucky Bite number,
    // the stamp, the invite) without touching anything.
    HFV.ticketId=d.ticketId||null;
    if(HFV.ticketId&&!HFV.poll)HFV.poll=setInterval(hfvPollStatus,3000);
    box.innerHTML=
      (sh?'<div class="hf-l-show"><div class="hf-l-eyebrow">'+(sh.passId?'Your invite':'Your reward')+'</div>'
        +'<div class="hf-l-show-title">'+hfEsc(sh.title)+'</div>'
        +'<div class="hf-l-show-sub">'+hfEsc(sh.sub||'')+'</div></div>':'')
    + '<div class="hf-v-qr" id="hf-v-qr">'+svg+'</div>'
    + '<div class="hf-v-bar"><i id="hf-v-bar"></i></div>'
    + (d.shortCode
        ? '<div class="hf-v-code">'+hfEsc(d.shortCode)+'</div>'
          +'<div class="hf-v-code-note">If the camera will not read it, your waiter can type these six characters.</div>'
        : '')
    + '<div class="hf-v-qr-msg" id="hf-v-msg" style="margin-top:.7rem;">Show this to your waiter.</div>'
    + (sh?'<button class="t-btn-ghost hf-l-back" onclick="hfvShowIdle()">Back</button>':'');
    hfvStartCountdown();
  }).catch(function(e){
    // A prize the waiter just gave, or an invite just used: that is the
    // happy ending, not an error.
    if(sh && /already used/i.test(e.message||'')){
      hfvStop(); HFV.showing=null;
      box.innerHTML='<div class="hf-l-done">&#10003;</div><div class="hf-v-qr-msg">Used. Enjoy!</div>'
        + '<button class="t-btn-ghost hf-l-back" onclick="hfvShowIdle()">Back</button>';
      hfvLoadLoyalty();
      return;
    }
    box.innerHTML=
      '<div class="t-err" style="display:block;">'+hfEsc(e.message||'Could not get a code.')+'</div>'
    + (sh?'<button class="t-btn-ghost hf-l-back" onclick="hfvShowIdle()">Back</button>'
         :'<button class="t-btn" onclick="hfvRequestCode()">Try again</button>');
  });
}

function hfvStartCountdown(){
  if(HFV.tick)clearInterval(HFV.tick);
  const total=Math.max(1,HFV.expiry-Date.now());
  HFV.tick=setInterval(function(){
    const bar=document.getElementById('hf-v-bar');
    const left=HFV.expiry-Date.now();
    if(bar)bar.style.width=Math.max(0,Math.min(100,(left/total)*100))+'%';
    if(left>0)return;

    clearInterval(HFV.tick);HFV.tick=null;
    // A code that has run out is replaced automatically, because the customer
    // is standing at a table and should not have to think about it. But an
    // account left open on a kitchen counter must not ask forever, so after
    // about a quarter of an hour it stops and waits to be asked.
    HFV.refreshes++;
    if(HFV.refreshes<=10){hfvRequestCode();return;}
    const box=document.getElementById('hf-v-checkin');
    if(box)box.innerHTML=
      '<div class="hf-v-qr-msg" style="margin-bottom:.8rem;">That code expired.</div>'
    + '<button class="t-btn" onclick="hfvRequestCode()">Show a new code</button>';
  },200);
}

// ── r32: THE WAITER CONFIRMED IT ────────────────────────────────────────────
function hfvPollStatus(){
  if(!HFV.ticketId||HFV.asking)return;
  if(document.hidden)return;          // the phone is locked or on another app: ask again when it is back
  HFV.asking=true;
  hfvApi('/api/checkins',{action:'visit_status',ticketId:HFV.ticketId}).then(function(d){
    HFV.asking=false;
    if(!d||!d.used)return;
    hfvStop(); HFV.showing=null;
    const box=document.getElementById('hf-v-checkin');
    if(!box)return;
    if(d.kind==='visit'){ hfvShowVisitResult(d.visit); }
    else{
      box.innerHTML='<div class="hf-l-done">&#10003;</div><div class="hf-v-qr-msg">'+(d.kind==='invite'?'Your invite was used.':'Your reward was given.')+' Enjoy!</div>'
        + '<button class="t-btn-ghost hf-l-back" onclick="hfvShowIdle()">Back</button>';
    }
    hfvLoadLoyalty(); hfvLoadCalendar();
  }).catch(function(){ HFV.asking=false; });
}

function hfvStampDots(have,every){
  var dots=''; const n=Math.min(every,30);
  for(var i=0;i<n;i++)dots+='<i class="'+(i<have?'on':'')+'"></i>';
  return every<=30?'<div class="hf-l-stamps">'+dots+'</div>':'';
}

// ── r33: THE PRIZE'S ICON, AND "TERMS AND CONDITIONS APPLY" ─────────────────
// The restaurant picks the prize (Meal, Drink, Shot, Dessert or its own words)
// and writes each reward's terms; every reward on screen links to them, on the
// restaurant's own terms page (rewards.html), at that reward.
const HF_PRIZE_ICONS={
  meal:'<path d="M7 3v18M4.5 3v5a2.5 2.5 0 0 0 5 0V3M17.5 21V3c-2 0-3.5 2.5-3.5 6s1.5 4.5 3.5 4.5"/>',
  drink:'<path d="M6.5 8h11l-1.4 12.2a1 1 0 0 1-1 .8H8.9a1 1 0 0 1-1-.8L6.5 8z"/><path d="M7 12.5h10"/><path d="M13.5 8l2-5H19"/>',
  shot:'<path d="M6 4h12l-2 16H8L6 4z"/><path d="M6.8 10h10.4"/>',
  dessert:'<path d="M4 20h16"/><path d="M5 20v-8l14-5v13"/><path d="M5 15.5h14"/><circle cx="17" cy="4.5" r="1.3"/>',
  other:'<path d="M12 3l2.6 5.3 5.9.9-4.3 4.1 1 5.8L12 16.4 6.8 19.1l1-5.8L3.5 9.2l5.9-.9z"/>'
};
function hfPrizeIcon(kind,size){
  const p=HF_PRIZE_ICONS[kind];
  if(!p)return '';
  const n=Number(size)||20;
  return '<svg class="hf-prize-ico" width="'+n+'" height="'+n+'" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">'+p+'</svg>';
}
// r35 (Sebastian, 16 Oct): "Terms and conditions apply" opens the restaurant's
// words for THAT reward right under it (tap again to fold them), instead of
// another page. Each reward has its own terms: the Lucky Bite's, the stamp
// card's and the invites'. They come from the restaurant's public terms
// (/api/checkins reward_terms), asked once per restaurant and kept on the page.
// The full page (/rewards) is still there, linked from the Terms of Service.
var HF_TERMS={};
function hfTermsLink(rid,which,short){
  return '<span class="hf-terms"><button type="button" class="hf-l-terms" aria-expanded="false" data-rid="'+Number(rid)+'" data-which="'+hfEsc(which)+'"'
    +' onclick="hfTermsToggle(event,this)">'+(short?'Terms apply':'Terms and conditions apply')+'</button>'
    +'<span class="hf-terms-text" role="note" hidden></span></span>';
}
function hfTermsGet(rid){
  if(!HF_TERMS[rid]){
    HF_TERMS[rid]=fetch('/api/checkins',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({action:'reward_terms',restaurantId:rid})})
      .then(function(r){return r.json().catch(function(){return {};}).then(function(d){
        if(!r.ok)throw new Error(d.error||'Could not open the terms.');
        var m={};(d.programs||[]).forEach(function(p){if(p&&p.kind)m[p.kind]=String(p.terms||'');});
        return m;
      });})
      .catch(function(e){delete HF_TERMS[rid];throw e;});
  }
  return HF_TERMS[rid];
}
function hfTermsToggle(ev,btn){
  if(ev){ev.preventDefault();ev.stopPropagation();}
  var box=btn&&btn.nextElementSibling;
  if(!box)return;
  if(btn.getAttribute('aria-expanded')==='true'){box.hidden=true;btn.setAttribute('aria-expanded','false');return;}
  btn.setAttribute('aria-expanded','true');box.hidden=false;
  box.textContent='Loading…';
  hfTermsTip(btn,box);
  var which=btn.getAttribute('data-which');
  hfTermsGet(Number(btn.getAttribute('data-rid'))).then(function(m){
    box.textContent=m[which]||'The restaurant has not written terms for this reward right now.';
  }).catch(function(e){box.textContent=(e&&e.message)||'Could not open the terms. Try again in a moment.';});
}

// r36 (Sebastian, 16 Oct, option C): the words open in a blue bubble whose tip points at the link,
// wherever the link sits (at the left of a card, or in the middle of a centred line).
function hfTermsTip(btn,box){
  try{
    var b=btn.getBoundingClientRect(),r=box.getBoundingClientRect();
    var x=b.left+Math.min(b.width/2,34)-r.left;
    box.style.setProperty('--hf-tip',Math.round(Math.max(16,Math.min(r.width-16,x)))+'px');
  }catch(e){}
}

// What the visit did, the moment it was confirmed.
function hfvShowVisitResult(v){
  const box=document.getElementById('hf-v-checkin');
  if(!box)return;
  var html='<div class="hf-l-done">&#10003;</div>'
    + '<div class="hf-l-vr-title">Visit confirmed</div>'
    + (v&&v.restaurant?'<div class="hf-l-vr-place">'+hfEsc(v.restaurant)+'</div>':'');
  if(v&&v.staff){
    html+='<div class="hf-l-staff">You’re on '+hfEsc(v.restaurant)+'’s team, so your visits here don’t earn rewards.</div>';
  }else if(v){
    const lk=v.lucky;
    if(lk&&lk.won){
      const given=lk.won.status==='used';
      html+='<div class="hf-l-vr-card win"><div class="hf-l-eyebrow">Lucky Bite</div>'
        + '<div class="hf-l-vr-head">&#127881; You won!</div>'
        + '<div class="hf-l-vr-big">#'+Number(lk.won.luckyNumber||lk.number).toLocaleString('en-US')+'</div>'
        + '<div class="hf-l-vr-prize">'+hfPrizeIcon(lk.kind,22)+hfEsc(lk.won.title)+'</div>'
        + '<div class="hf-l-vr-sub">'+(given?'Given &#10003;':'Your waiter gives it to you now, in this visit.')+'</div>'
        + hfTermsLink(v.restaurantId,'lucky')+'</div>';
    }else if(lk&&lk.number){
      html+='<div class="hf-l-vr-card"><div class="hf-l-eyebrow">Lucky Bite</div>'
        + '<div class="hf-l-vr-line">Your number: <b>#'+Number(lk.number).toLocaleString('en-US')+'</b></div>'
        + '<div class="hf-l-vr-sub">#'+Number(lk.nextAt).toLocaleString('en-US')+' wins '+hfEsc(lk.prize)+' &middot; '+Number(lk.toGo).toLocaleString('en-US')+' to go</div>'
        + hfTermsLink(v.restaurantId,'lucky')+'</div>';
    }
    const c=v.card;
    if(c&&c.stamps){
      html+='<div class="hf-l-vr-card"><div class="hf-l-eyebrow">Stamp card</div>'
        + (c.earned
            ? '<div class="hf-l-vr-line"><b>Card full!</b> '+hfEsc(c.earned.title)+' is in your rewards below.</div>'
            : '<div class="hf-l-vr-line">'+c.stamps.have+' of '+c.stamps.every+'</div>'+hfvStampDots(c.stamps.have,c.stamps.every)
              +'<div class="hf-l-vr-sub">'+hfEsc(c.stamps.reward)+' after '+c.stamps.every+' visits.</div>')
        + hfTermsLink(v.restaurantId,'stamps')+'</div>';
    }
    const iv=v.invite;
    if(iv&&iv.canMake){
      html+='<button class="t-btn" onclick="hfvInviteStart('+Number(v.restaurantId)+')">Invite a friend: pick a dish</button>'
        + '<div class="hf-v-qr-msg">'+hfEsc(iv.discount)+' on the dish you pick, for one friend. '+hfTermsLink(v.restaurantId,'invite',true)+'</div>';
    }
  }
  html+='<button class="t-btn-ghost hf-l-back" onclick="hfvShowIdle()">Done</button>';
  box.innerHTML=html;
  hfvToTop();
}

// The check-in box is the first thing under My Visits' header (which stays at
// the top while the list scrolls): what changes there is brought into view by
// scrolling the list back to the top, so the header never covers it.
function hfvToTop(){
  const b=document.querySelector('#hf-v-overlay .hf-v-box');
  if(!b)return;
  try{b.scrollTo({top:0,behavior:'smooth'});}catch(e){b.scrollTop=0;}
}

// r72 (27 Nov 2026, the check of both websites): a part of the menu in words — the restaurant's own on its website
// (Havana's "Aperitivos", site.js labels), else The Hungry Fork's. Invite a friend showed "starters", "entree".
var HF_PART_WORDS={'chefs-pick':"Chef's Pick",starters:'Appetizers',appetizers:'Appetizers',entree:'Entrées',sandwiches:'Burgers & Sandwiches',tacos:'Tacos & More',
  salads:'Salads',sides:'Sides',desserts:'Desserts',brunch:'Brunch',drinks:'Drinks'};
function hfPartWord(k){var L=window.HF_SITE&&HF_SITE.labels;return (L&&L[k])||HF_PART_WORDS[k]||String(k).replace(/-/g,' ');}
// ── r32: INVITE A FRIEND — pick a dish, then a QR the friend scans ──────────
function hfvDishThumb(img){
  if(!img)return '<span class="hf-l-dish-img none">&#127869;</span>';
  // The menu's own way (hfImgSrc): Vercel's small copy, or the photo itself.
  return '<img class="hf-l-dish-img" src="'+hfEsc(hfImgSrc(img,40))+'" data-orig="'+hfEsc(img)+'" alt="" loading="lazy" onerror="if(!hfImgBack(this))this.style.visibility=\'hidden\'">';
}
function hfvInviteStart(rid){
  hfvStop(); HFV.showing=null;
  const box=document.getElementById('hf-v-checkin');
  if(!box)return;
  box.innerHTML='<div class="hf-v-qr-msg">Opening the menu…</div>';
  hfvToTop();
  hfvApi('/api/checkins',{action:'invite_dishes',restaurantId:rid}).then(function(d){
    const list=d.dishes||[];
    var last=null, items='';
    list.forEach(function(x){
      if(x.category&&x.category!==last){ last=x.category; items+='<div class="hf-l-dish-cat">'+hfEsc(hfPartWord(x.category))+'</div>'; }   // r72: words, not "entree"
      items+='<label class="hf-l-dish"><input type="radio" name="hf-l-dish" value="'+Number(x.id)+'" onchange="document.getElementById(\'hf-l-make\').disabled=false">'
        + hfvDishThumb(x.image)+'<span>'+hfEsc(x.name)+'</span></label>';
    });
    box.innerHTML='<div class="hf-l-eyebrow">Invite a friend</div>'
      + '<div class="hf-l-pick-title">Which dish do you recommend?</div>'
      + '<div class="hf-v-qr-msg">Your friend gets '+hfEsc(d.discount)+' on it, from tomorrow, for '+Number(d.days)+' days.</div>'
      + '<div class="hf-l-dishes">'+(items||'<div class="hf-v-qr-msg">The menu is empty.</div>')+'</div>'
      + '<button class="t-btn" id="hf-l-make" disabled onclick="hfvInviteMake('+Number(rid)+')">Show the invite QR</button>'
      + '<button class="t-btn-ghost hf-l-back" onclick="hfvShowIdle()">Cancel</button>';
  }).catch(function(e){
    box.innerHTML='<div class="t-err" style="display:block;">'+hfEsc(e.message||'Could not open the menu.')+'</div>'
      + '<button class="t-btn-ghost hf-l-back" onclick="hfvShowIdle()">Back</button>';
  });
}
function hfvInviteMake(rid){
  const pick=document.querySelector('input[name="hf-l-dish"]:checked');
  if(!pick)return;
  const btn=document.getElementById('hf-l-make');
  if(btn){btn.disabled=true;btn.textContent='Making it…';}
  hfvApi('/api/checkins',{action:'invite_make',restaurantId:rid,dishId:Number(pick.value)}).then(function(d){
    hfvInviteShow(d); hfvLoadLoyalty();
  }).catch(function(e){
    const box=document.getElementById('hf-v-checkin');
    if(box)box.innerHTML='<div class="t-err" style="display:block;">'+hfEsc(e.message||'Could not make the invite.')+'</div>'
      + '<button class="t-btn-ghost hf-l-back" onclick="hfvShowIdle()">Back</button>';
  });
}
function hfvInviteOpen(passId){
  hfvStop(); HFV.showing=null;
  const box=document.getElementById('hf-v-checkin');
  if(box)box.innerHTML='<div class="hf-v-qr-msg">Making your code…</div>';
  hfvApi('/api/checkins',{action:'invite_qr',passId:passId}).then(hfvInviteShow).catch(function(e){
    if(box)box.innerHTML='<div class="t-err" style="display:block;">'+hfEsc(e.message||'Could not open it.')+'</div>'
      + '<button class="t-btn-ghost hf-l-back" onclick="hfvShowIdle()">Back</button>';
  });
}
function hfvInviteShow(d){
  const box=document.getElementById('hf-v-checkin');
  if(!box)return;
  const iv=d.invite||{};
  const svg=(typeof d.svg==='string'&&d.svg.trim().slice(0,4)==='<svg')?d.svg:'';
  HFV.lastInvite={code:iv.code,link:d.link,dish:iv.dishName,discount:iv.discount,restaurant:iv.restaurant};
  box.innerHTML='<div class="hf-l-show"><div class="hf-l-eyebrow">Your invite</div>'
    + '<div class="hf-l-show-title">'+hfEsc(iv.dishName||iv.discount)+'</div>'
    + '<div class="hf-l-show-sub">'+hfEsc(iv.discount)+(iv.dishName?' on this dish':'')+' &middot; '+hfEsc(iv.restaurant||'')+'</div></div>'
    + (svg?'<div class="hf-v-qr" id="hf-v-qr">'+svg+'</div>':'')
    + '<div class="hf-v-code">'+hfEsc(iv.code||'')+'</div>'
    + '<div class="hf-v-code-note">Your friend scans this with their phone camera and saves it with their own number. One friend, one time.</div>'
    + '<button class="t-btn" onclick="hfvShareInvite(\''+hfEsc(iv.code||'')+'\',this)">Send it as a link</button>'
    + '<button class="t-btn-ghost hf-l-back" onclick="hfvShowIdle()">Done</button>';
  hfvToTop();
}

// ── r31: LUCKY BITE · STAMPS · INVITES ──────────────────────────────────────
// What each restaurant offers its guests, and what this guest has won. All of
// it is decided on the server (the counting is in the database); this only
// shows it, and asks for the 90-second QR when a prize or an invite is used.
// Every reward is the restaurant's own: the note at the bottom says so.
function hfvLoadLoyalty(){
  const box=document.getElementById('hf-v-loyalty');
  if(!box)return;
  hfvApi('/api/checkins',{action:'loyalty'}).then(function(d){
    HFV.loyalty=d;
    hfvRenderLoyalty();
  }).catch(function(){
    // Rewards are a bonus on this screen: if they cannot be read, the check-in
    // and the calendar still work, so nothing is shown rather than an error.
    HFV.loyalty=null; box.innerHTML='';
  });
}

function hfvOrdinal(n){
  n=Number(n); const t=n%100, u=n%10;
  return n.toLocaleString('en-US')+((t>=11&&t<=13)?'th':u===1?'st':u===2?'nd':u===3?'rd':'th');
}

function hfvDate(iso){
  const d=new Date(String(iso).length===10?iso+'T12:00:00Z':iso);
  return d.toLocaleDateString('en-US',{month:'short',day:'numeric',timeZone:'America/New_York'});
}
// "Thu, Oct 15" (r35: when a friend's invite starts to work)
function hfvDay(iso){
  const d=new Date(String(iso).length===10?iso+'T12:00:00Z':iso);
  return d.toLocaleDateString('en-US',{weekday:'short',month:'short',day:'numeric',timeZone:'America/New_York'});
}

function hfvRenderLoyalty(){
  const box=document.getElementById('hf-v-loyalty');
  const L=HFV.loyalty;
  if(!box)return;
  if(!L||!L.ready){box.innerHTML='';return;}
  const programs=L.programs||[], rewards=L.rewards||[], given=L.invitesGiven||[], received=L.invitesReceived||[];
  if(!programs.length&&!rewards.length&&!received.length){box.innerHTML='';return;}
  var html='<div class="hf-l">';
  const ready=rewards.filter(function(r){return r.status==='ready';});
  const mineToUse=received.filter(function(p){return p.status==='saved';});
  if(ready.length||mineToUse.length){
    // An invite saved today only works from tomorrow, so the heading says
    // "Ready to use" only when everything under it works today.
    const allToday=mineToUse.every(function(p){return p.usableToday;});
    html+='<div class="hf-l-eyebrow">'+(allToday?'Ready to use':'Your rewards')+'</div>';
    ready.forEach(function(r){
      const sub=(r.kind==='lucky'?'Lucky Bite #'+r.luckyNumber:'Stamp card · '+r.visits+' visits')
        +' · '+r.restaurant+' · until '+hfvDate(r.expiresAt);
      html+='<div class="hf-l-prize"><div class="hf-l-prize-icon">'+(r.kind==='lucky'?'&#127881;':'&#9733;')+'</div>'
        +'<div class="hf-l-prize-text"><b>'+hfEsc(r.title)+'</b><span>'+hfEsc(sub)+'</span>'+hfTermsLink(r.restaurantId,r.kind==='lucky'?'lucky':'stamps',true)+'</div>'
        +'<button class="hf-l-btn" onclick="hfvShowPrize(\'reward\','+Number(r.id)+')">Show my reward</button></div>';
    });
    mineToUse.forEach(function(p){
      const sub=(p.dishName?'On '+p.dishName+' · ':'')+'Invite from a friend · '+p.restaurant+' · until '+hfvDate(p.expiresAt);
      html+='<div class="hf-l-prize invite"><div class="hf-l-prize-icon">&#127873;</div>'
        +'<div class="hf-l-prize-text"><b>'+hfEsc(p.discount)+'</b><span>'+hfEsc(sub)+'</span>'
        // r35: a friend's invite works from the day after it was made; until then the
        // button waits, and this says when its QR code (Show my invite) will be there.
        +(p.usableToday?'':'<span class="hf-l-when">Show my invite opens its QR code from '+hfEsc(hfvDay(p.usableFrom))+' (5 AM).</span>')
        +hfTermsLink(p.restaurantId,'invite',true)+'</div>'
        +(p.usableToday
           ?'<button class="hf-l-btn" onclick="hfvShowPrize(\'pass\','+Number(p.id)+')">Show my invite</button>'
           :'<button class="hf-l-btn" disabled>From '+hfEsc(hfvDate(p.usableFrom))+'</button>')
        +'</div>';
    });
  }
  programs.forEach(function(g){
    html+='<div class="hf-l-place"><div class="hf-l-eyebrow">'+hfEsc(g.restaurant)+'</div>';
    // r32: the restaurant's own team never earns rewards there; say so plainly.
    if(g.staff)html+='<div class="hf-l-staff">You’re on '+hfEsc(g.restaurant)+'’s team, so your visits here don’t earn rewards.</div>';
    if(g.lucky){
      const lk=g.lucky;
      html+='<div class="hf-l-row"><div class="hf-l-title">Lucky Bite</div>'
        +'<div class="hf-l-note">'+hfPrizeIcon(lk.kind,16)+'Every '+hfvOrdinal(lk.every)+' visit wins: '+hfEsc(lk.prize)+'. Every visit the staff confirm gets a number.</div>'
        +'<div class="hf-l-next">Next winner: <b>#'+Number(lk.nextAt).toLocaleString('en-US')+'</b> &middot; '+Number(lk.toGo).toLocaleString('en-US')+' to go</div>'
        +'<div class="hf-l-today">'+(lk.today
            ?'Today you are #'+Number(lk.today).toLocaleString('en-US')+'.'
            :(lk.last?'Your last number: #'+Number(lk.last).toLocaleString('en-US')+'. ':'')+'Check in at the restaurant to get a number.')+'</div>'
        +hfTermsLink(g.restaurantId,'lucky')+'</div>';
    }
    if(g.stamps){
      const st=g.stamps;
      html+='<div class="hf-l-row"><div class="hf-l-title">Stamp card <small>'+st.have+' of '+st.every+'</small></div>'
        +hfvStampDots(st.have,st.every)
        +'<div class="hf-l-note">'+hfPrizeIcon(st.kind,16)+hfEsc(st.reward)+' after '+st.every+' scanned visits.</div>'
        +hfTermsLink(g.restaurantId,'stamps')+'</div>';
    }
    if(g.invite){
      const mine=given.filter(function(p){return String(p.restaurantId)===String(g.restaurantId);});
      const open=mine.filter(function(p){return p.status==='open';});
      html+='<div class="hf-l-row"><div class="hf-l-title">Invite a friend</div>'
        +'<div class="hf-l-note">After a visit, pick a dish you recommend: a friend gets '+hfEsc(g.invite.discount)+' on it, from the next day, for '+g.invite.days+' days. They save it with their own phone number.</div>'
        +hfTermsLink(g.restaurantId,'invite');
      if(g.invite.canMake)html+='<button class="hf-l-btn hf-l-make" onclick="hfvInviteStart('+Number(g.restaurantId)+')">Invite a friend: pick a dish</button>';
      open.forEach(function(p){
        html+='<div class="hf-l-share"><span class="hf-l-share-text"><b>'+hfEsc(p.dishName||p.discount)+'</b><span class="hf-l-code">'+hfEsc(p.code)+'</span></span>'
          +'<span class="hf-l-share-btns"><button class="hf-l-btn" onclick="hfvInviteOpen('+Number(p.id)+')">QR</button>'
          +'<button class="hf-l-btn ghost" onclick="hfvShareInvite(\''+hfEsc(p.code)+'\',this)">Share</button></span></div>';
      });
      mine.filter(function(p){return p.status!=='open';}).slice(0,3).forEach(function(p){
        html+='<div class="hf-l-past">'+(p.status==='used'?'Used by a friend &#10003;':'Saved by a friend')+' &middot; '+hfEsc(p.dishName||p.discount)+'</div>';
      });
      if(!g.invite.canMake&&!mine.length&&!g.staff)html+='<div class="hf-l-today">After each confirmed visit you can invite a friend.</div>';
      html+='</div>';
    }
    html+='</div>';
  });
  const past=rewards.filter(function(r){return r.status!=='ready';})
    .concat(received.filter(function(p){return p.status==='used'||p.status==='expired';}));
  if(past.length){
    html+='<details class="hf-l-old"><summary>Used and expired ('+past.length+')</summary>'
      +past.map(function(x){
        const used=x.status==='used';
        return '<div class="hf-l-past">'+hfEsc(x.title||x.discount)+' &middot; '+hfEsc(x.restaurant)+' &middot; '
          +(used?'used':'expired')+(x.redeemedAt||x.expiresAt?' '+hfvDate(used&&x.redeemedAt?x.redeemedAt:x.expiresAt):'')+'</div>';
      }).join('')+'</details>';
  }
  html+='<div class="hf-l-legal">Rewards and discounts are offered and given by each restaurant. Seb&rsquo;s Analytics and Fork&rsquo;s Rating do not give or pay for them.</div>';
  html+='</div>';
  box.innerHTML=html;
}

function hfvShowPrize(kind, id){
  const L=HFV.loyalty||{};
  var title='', sub='';
  if(kind==='reward'){
    const r=(L.rewards||[]).find(function(x){return Number(x.id)===Number(id);});
    if(!r)return;
    title=r.title; sub=(r.kind==='lucky'?'Lucky Bite #'+r.luckyNumber:'Stamp card')+' · '+r.restaurant;
    HFV.showing={rewardId:Number(id), title:title, sub:sub};
  }else{
    const p=(L.invitesReceived||[]).find(function(x){return Number(x.id)===Number(id);});
    if(!p)return;
    title=p.dishName?p.discount+' · '+p.dishName:p.discount; sub='Invite from a friend · '+p.restaurant;
    HFV.showing={passId:Number(id), title:title, sub:sub};
  }
  hfvStop();
  const keep=HFV.showing;
  HFV.refreshes=0;
  HFV.showing=keep;
  hfvRequestCode();
  const box=document.getElementById('hf-v-checkin');
  hfvToTop();
}

function hfvShareInvite(code,btn){
  const L=HFV.loyalty||{};
  const p=(L.invitesGiven||[]).find(function(x){return x.code===code;})
        ||(HFV.lastInvite&&HFV.lastInvite.code===code?{restaurant:HFV.lastInvite.restaurant,discount:HFV.lastInvite.discount,dishName:HFV.lastInvite.dish}:null);
  const link=location.origin+'/invite?c='+encodeURIComponent(code);
  const text=(p?p.restaurant+': '+(p.dishName?'try the '+p.dishName+', '+p.discount+' on it':p.discount)+', for you. ':'')
    +'Save it with your phone number, then show it at the restaurant.';
  if(navigator.share){
    navigator.share({title:p?p.restaurant:'An invite',text:text,url:link}).catch(function(){});
    return;
  }
  const done=function(){doneOn(btn,'Link copied ✓');};
  if(navigator.clipboard&&navigator.clipboard.writeText){
    navigator.clipboard.writeText(text+' '+link).then(done,function(){prompt('Copy this link',link);});
  }else prompt('Copy this link',link);
}

// ── The calendars ──
function hfvLoadCalendar(){
  const box=document.getElementById('hf-v-calendar');
  if(!box)return;
  if(!HFV.loaded)box.innerHTML='<div class="hf-v-empty">Loading your visits…</div>';
  hfvApi('/api/checkins',{action:'list'}).then(function(d){
    HFV.visits=Array.isArray(d.visits)?d.visits:[];
    HFV.places=Array.isArray(d.restaurants)?d.restaurants:[];
    // The restaurant's clock, not the phone's. Someone opening this from
    // California should still see the New York day marked.
    HFV.today=d.today||'';
    if(!HFV.year){
      const parts=(HFV.today||'1970-01-01').split('-');
      HFV.year=Number(parts[0]);HFV.month=Number(parts[1])-1;
    }
    HFV.loaded=true;
    hfvRender();
  }).catch(function(e){
    box.innerHTML='<div class="hf-v-empty">'+hfEsc(e.message||'Could not load your visits.')+'</div>';
  });
}

function hfvPick(id){HFV.place=id;hfvRender();}
function hfvMonthStep(n){
  var m=HFV.month+n, y=HFV.year;
  if(m<0){m=11;y--;}
  if(m>11){m=0;y++;}
  HFV.year=y;HFV.month=m;
  hfvRender();
}

function hfvPad(n){return (n<10?'0':'')+n;}
function hfvKey(y,m,d){return y+'-'+hfvPad(m+1)+'-'+hfvPad(d);}

function hfvRender(){
  const box=document.getElementById('hf-v-calendar');
  if(!box)return;

  if(!HFV.visits.length){
    box.innerHTML='<div class="hf-v-empty">No visits yet.<br>Check in at a restaurant and this fills up.</div>';
    return;
  }

  // The two calendars Sebastian asked for are one calendar and a filter: "All"
  // is every restaurant together, and each pill is that restaurant on its own.
  const mine=HFV.place==='all'
    ? HFV.visits
    : HFV.visits.filter(function(v){return String(v.restaurantId)===String(HFV.place);});
  // How many visits fell on each day, not merely whether one did. On the "All"
  // view a person can lunch at one restaurant and dine at another, which is two
  // visits on one square — and a tally that counted squares would disagree with
  // the all-time total sitting next to it.
  const days={};
  mine.forEach(function(v){days[v.date]=(days[v.date]||0)+1;});

  // A row of pills was fine for two restaurants and fell apart at twenty — it
  // wrapped to three lines and pushed the calendar off the screen. A dropdown
  // is one line tall whatever the number, and it is the same control the
  // manager page already uses to switch restaurant.
  //
  // Each line carries its own count, so choosing between twenty restaurants
  // does not mean opening twenty of them to find out.
  const counts={};
  HFV.visits.forEach(function(v){
    counts[v.restaurantId]=(counts[v.restaurantId]||0)+1;
  });
  const sorted=HFV.places.slice().sort(function(a,b){
    return String(a.name||'').localeCompare(String(b.name||''));
  });

  var pills='<select class="hf-v-select" id="hf-v-place" aria-label="Which restaurant"'
    + ' onchange="hfvPick(this.value)">'
    + '<option value="all"'+(HFV.place==='all'?' selected':'')+'>'
    +   'All restaurants &nbsp;&middot;&nbsp; '+HFV.visits.length
    +   (HFV.visits.length===1?' visit':' visits')
    + '</option>';
  sorted.forEach(function(p){
    const n=counts[p.id]||0;
    pills+='<option value="'+hfEsc(p.id)+'"'+(String(HFV.place)===String(p.id)?' selected':'')+'>'
      + hfEsc(p.name)+' &nbsp;&middot;&nbsp; '+n+(n===1?' visit':' visits')
      + '</option>';
  });
  pills+='</select>';

  const monthName=new Date(Date.UTC(HFV.year,HFV.month,1))
    .toLocaleDateString('en-US',{month:'long',year:'numeric',timeZone:'UTC'});

  // Nobody has visits in the future, so the forward arrow stops at this month.
  const nowParts=(HFV.today||'1970-01-01').split('-');
  const atNow=(HFV.year>Number(nowParts[0]))||(HFV.year===Number(nowParts[0])&&HFV.month>=Number(nowParts[1])-1);

  var head='<div class="hf-v-month">'
    + '<button class="hf-v-arrow" onclick="hfvMonthStep(-1)" aria-label="Previous month">&#8249;</button>'
    + '<div class="hf-v-month-name">'+hfEsc(monthName)+'</div>'
    + '<button class="hf-v-arrow" onclick="hfvMonthStep(1)" aria-label="Next month"'+(atNow?' disabled':'')+'>&#8250;</button>'
    + '</div>';

  var grid='<div class="hf-v-grid">';
  ['S','M','T','W','T','F','S'].forEach(function(d){grid+='<div class="hf-v-dow">'+d+'</div>';});
  const first=new Date(Date.UTC(HFV.year,HFV.month,1)).getUTCDay();
  const total=new Date(Date.UTC(HFV.year,HFV.month+1,0)).getUTCDate();
  for(var i=0;i<first;i++)grid+='<div class="hf-v-day empty"></div>';
  var thisMonth=0;
  for(var d=1;d<=total;d++){
    const key=hfvKey(HFV.year,HFV.month,d);
    const count=days[key]||0;
    var cls='hf-v-day';
    if(count){cls+=' went';thisMonth+=count;}
    // Two restaurants in one day is one square but two visits, so the square
    // says so rather than quietly hiding one of them.
    if(count>1)cls+=' multi';
    if(key===HFV.today)cls+=' today';
    grid+='<div class="'+cls+'"'+(count>1?' title="'+count+' visits"':'')+'>'+d
       +(count>1?'<i class="hf-v-dots">'+new Array(Math.min(count,3)+1).join('&bull;')+'</i>':'')
       +'</div>';
  }
  grid+='</div>';

  const last=mine.length?mine.map(function(v){return v.date;}).sort().pop():null;
  const lastLabel=last
    ? new Date(last+'T12:00:00Z').toLocaleDateString('en-US',{month:'short',day:'numeric',timeZone:'UTC'})
    : '—';

  const tally='<div class="hf-v-tally">'
    + '<div><b>'+thisMonth+'</b><span>This month</span></div>'
    + '<div><b>'+mine.length+'</b><span>All time</span></div>'
    + '<div><b>'+hfEsc(lastLabel)+'</b><span>Last visit</span></div>'
    + '</div>';

  box.innerHTML=pills+head+grid+tally;
}

(function(){
  const host=document.createElement('div');
  host.innerHTML=HF_VISITS_HTML;
  while(host.firstChild)document.body.appendChild(host.firstChild);
})();

// ── THE RESTAURANT'S OPENING HOURS (r27, Sebastian 12 Oct) ──
// The bottom of the site and the Reservations page say the hours the manager
// chose (Reservations → Opening hours), not a line written once into a page.
// Any element with data-hf-hours="foot" (or "hero") is filled with them. It
// stays empty and hidden until they are known, so a page never shows hours
// that are not the real ones. The last answer is kept in this browser: the next
// page opens with the hours already there, and the fresh answer replaces them a
// moment later. The server's answer is the week as saved: weekday 0 is Sunday,
// a day with two services has two rows, and a closing time earlier than the
// opening time means after midnight.
var HF_HOURS={rows:null,asked:false};
var HF_WEEK=['Sun','Mon','Tue','Wed','Thu','Fri','Sat'];
// "14:00" -> "2pm", "13:30" -> "1:30pm", "00:00" -> "12am", "12:00" -> "12pm"
function hfClock(t){
  var h=Number(String(t).slice(0,2)), m=String(t).slice(3,5);
  var ap=h>=12?'pm':'am';
  h=h%12; if(h===0)h=12;
  return h+(m==='00'?'':':'+m)+ap;
}
// The week in words, Monday first, days with the same hours together: one line
// each. style 'foot': "Mon–Tue 2pm–11pm"; 'hero': "Mon–Tue 2pm – 11pm", and
// when every day is the same, "Open every day" over "12pm – 11pm".
function hfHoursLines(rows,style){
  var hero=style==='hero', dash=hero?' \u2013 ':'\u2013';
  var by=[[],[],[],[],[],[],[]];
  (Array.isArray(rows)?rows:[]).forEach(function(r){
    var d=(r&&typeof r==='object'&&typeof r.weekday==='number')?r.weekday:-1;   // a null or odd row is skipped, never read
    if(Number.isInteger(d)&&d>=0&&d<=6&&/^\d\d:\d\d/.test(String(r.opens))&&/^\d\d:\d\d/.test(String(r.closes)))
      by[d].push([String(r.opens).slice(0,5),String(r.closes).slice(0,5)]);
  });
  if(!by.some(function(a){return a.length;}))return [];
  var order=[1,2,3,4,5,6,0];
  var sig=order.map(function(d){
    return by[d].sort(function(a,b){return a[0]<b[0]?-1:a[0]>b[0]?1:0;})
      .map(function(s){return hfClock(s[0])+dash+hfClock(s[1]);}).join(', ');
  });                                   // '' = a day they do not open
  var groups=[];
  order.forEach(function(d,i){
    var g=groups[groups.length-1];
    if(g&&g.sig===sig[i])g.to=d; else groups.push({from:d,to:d,sig:sig[i]});
  });
  if(groups.length===1&&groups[0].sig)return hero?['Open every day',groups[0].sig]:['Mon\u2013Sun '+groups[0].sig];
  return groups.map(function(g){
    return HF_WEEK[g.from]+(g.to===g.from?'':'\u2013'+HF_WEEK[g.to])+' '+(g.sig||'closed');
  });
}
// The week as one sentence, for a paragraph: "Open every day, 12pm–11pm." ·
// "Open Mon–Tue 2pm–11pm; Wed–Fri 1pm–11pm; Sat–Sun 12pm–2am." · "Open Tue–Sun 5pm–11pm; closed Mon."
function hfHoursSentence(rows){
  var lines=hfHoursLines(rows,'foot');
  if(!lines.length)return '';
  if(lines.length===1&&lines[0].indexOf('Mon\u2013Sun ')===0)return 'Open every day, '+lines[0].slice(8)+'.';
  var open=[],shut=[];
  lines.forEach(function(l){var m=/^(.*) closed$/.exec(l);if(m)shut.push(m[1]);else open.push(l);});
  return (open.length?'Open '+open.join('; '):'')+(open.length&&shut.length?'; ':'')
    +(shut.length?(open.length?'closed ':'Closed ')+shut.join(', '):'')+'.';
}
// The same, as the HTML that goes inside the element ('' until the hours are known).
function hfHoursHtml(style){
  if(!HF_HOURS.rows)return '';
  if(style==='about')return hfEsc(hfHoursSentence(HF_HOURS.rows));
  var lines=hfHoursLines(HF_HOURS.rows,style).map(hfEsc).join('<br>');
  return (style==='hero'&&lines)?'<br>'+lines:lines;      // the hero's lines follow the address on a new line, as plain lines of text
}
function hfHoursFill(){
  var els=document.querySelectorAll('[data-hf-hours]');
  for(var i=0;i<els.length;i++){
    var html=hfHoursHtml(els[i].getAttribute('data-hf-hours'));
    els[i].innerHTML=html;
    if(!els[i].hasAttribute('data-hf-keep'))els[i].style.display=html?'':'none';   // data-hf-keep: the page keeps its room
  }
  hfHolFill();
  hfGradeFill();
}

// ── THE SANITARY INSPECTION GRADE (r34, Sebastian 15 Oct) ──
// The letter the manager chose in Settings (A, B or C), or none: then nothing
// is shown. It rides in the same answer as the hours (the `hours` action, or
// the `slots` answer with withHours), and is kept with them in the browser.
// An answer without it (an older server, or migration 24 not run) means none.
// Elements with data-hf-grade get the card's picture, and the attribute's
// words under it when there are any ("Sanitary Inspection Grade").
var HF_GRADES={A:1,B:1,C:1};
function hfGrade(){ return HF_GRADES[HF_HOURS.grade]?HF_HOURS.grade:null; }
function hfGradeHtml(label,labelClass){
  var g=hfGrade();
  if(!g)return '';
  var f='grade-'+g.toLowerCase()+'.png';
  return '<img src="/_vercel/image?url=%2F'+f+'&w=256&q=75" data-orig="/'+f+'" onerror="this.onerror=null;this.src=this.dataset.orig" alt="Sanitary inspection grade '+g+'">'
    +(label?'<div class="'+(labelClass||'cave-grade-label')+'">'+hfEsc(label)+'</div>':'');
}
// r35: the home page's grade (over the video) and its dish cards follow the
// choice too; data-hf-grade-label-class gives the words their own look there.
function hfGradeFill(){
  var els=document.querySelectorAll('[data-hf-grade]');
  for(var i=0;i<els.length;i++){
    var html=hfGradeHtml(els[i].getAttribute('data-hf-grade'),els[i].getAttribute('data-hf-grade-label-class'));
    if(els[i].getAttribute('data-hf-grade-now')!==(hfGrade()||'')){ els[i].innerHTML=html; els[i].setAttribute('data-hf-grade-now',hfGrade()||''); }
    els[i].style.display=html?'':'none';
  }
}
// The answer of the server (the `hours` action, or the `slots` answer that
// carries the same things when a page asks with withHours): the week, the coming
// holidays and the restaurant's time zone. Returns false when it is not one.
function hfHoursApply(d){
  if(!d||!Array.isArray(d.hours))return false;
  HF_HOURS.rows=d.hours;
  HF_HOURS.holidays=Array.isArray(d.holidays)?d.holidays:[];
  HF_HOURS.tz=typeof d.timezone==='string'?d.timezone:null;
  HF_HOURS.grade=HF_GRADES[d.grade]?d.grade:null;           // r34
  HF_HOURS.top=hfTopClean(d.top);                            // r36
  HF_HOURS.caveOrder=hfOrderClean(d.top&&d.top.order);       // r40
  HF_HOURS.social=hfSocialClean(d.social);                   // r52
  HF_HOURS.pairings=!(d.top&&d.top.pairings===false);        // 23 Nov: the drink recommendations on the dishes (migration 40)
  HF_HOURS.design=hfDesignClean(d.top&&d.top.design);        // 23 Nov: the menu's design, food and drinks (migration 41)
  HF_HOURS.happyHour=hfHHClean(d.top&&d.top.happyHour);      // r58: when the Happy Hour is (migration 42)
  HF_HOURS.brunch=hfHHClean(d.top&&d.top.brunch);            // r72: when the Brunch is, in words (migration 49)
  HF_HOURS.menuHours=hfMenuHoursClean(d.top&&d.top.menuHours);   // r72: when the Brunch and the Happy Hour are served
  try{localStorage.setItem('hf_hours',JSON.stringify({rows:d.hours,holidays:HF_HOURS.holidays,tz:HF_HOURS.tz,grade:HF_HOURS.grade,top:HF_HOURS.top,caveOrder:HF_HOURS.caveOrder,social:HF_HOURS.social,pairings:HF_HOURS.pairings,design:HF_HOURS.design,happyHour:HF_HOURS.happyHour,brunch:HF_HOURS.brunch,menuHours:HF_HOURS.menuHours,at:Date.now()}));}catch(e){}
  hfHoursFill();
  HF_HOURS.fresh=true;
  try{document.dispatchEvent(new Event('hf-hours'));}catch(e){}
  return true;
}
// r36 (Sebastian, 16 Oct): how many dishes each Top Rated cave of the menu shows
// (0: not on the menu), as the manager chose in the manager page → Menu. It
// rides with the hours too. Missing (an older server, migration 25 not run):
// null, and the menu shows the four caves with 5 dishes each.
function hfTopClean(t){
  if(!t||typeof t!=='object')return null;
  var out={},ok=true;
  ['starters','entree','salads','drinks'].forEach(function(k){var n=t[k];if(typeof n==='number'&&n%1===0&&n>=0&&n<=10)out[k]=n;else ok=false;});
  return ok?out:null;
}
// r40 (Sebastian, 19 Oct and 20 Oct 01:02): what comes first in the menu's carousel and in the drinks' carousel,
// and the caves taken off the menu, as the manager chose: { main:[...], drinks:[...], hidden:[...] } (the caves'
// names). Missing: null, and the menu keeps its own order with every cave.
function hfOrderClean(o){
  if(!o||typeof o!=='object')return null;
  var out={};
  ['main','drinks','hidden'].forEach(function(s){out[s]=Array.isArray(o[s])?o[s].filter(function(k){return typeof k==='string'&&/^[a-z-]{2,30}$/.test(k);}).slice(0,20):[];});
  return out;
}
// 23 Nov 2026 (Sebastian, 03:58): how guests look through the menu, as the manager chose (Manager → Menu → Menu
// design): { main, drinks }, each 'original', 'rows', 'grid' or 'wheel'. Missing (an older server, migration 41
// not run): null, and the menu shows the original carousel.
function hfDesignClean(o){
  if(!o||typeof o!=='object')return null;
  var ok={original:1,rows:1,grid:1,wheel:1},out={};
  ['main','drinks'].forEach(function(s){out[s]=ok[o[s]]?o[s]:'original';});
  return out;
}
// r58 (23 Nov 2026): when the Happy Hour is, in the restaurant's words (Manager → Menu → Happy Hour): "Every day, 2 PM
// to 7 PM". Missing or empty: '' (the menu then says nothing about when).
function hfHHClean(t){
  return typeof t==='string'?t.replace(/[\u0000-\u001f\u007f<>]/g,'').replace(/\s+/g,' ').trim().slice(0,80):'';
}
// r72 (26 Nov 2026, Sebastian: "three different menus … Menu, Brunch Menu and Happy Hour Menu"): when the Brunch and
// the Happy Hour are served, so the menu opens on the one being served now (Manager → Menu → Brunch and Happy Hour):
// { brunch:[{days:[0,6],from:'11:00',to:'16:00'}], 'happy-hour':[…] } (0 = Sunday; the restaurant's own time).
// Missing (an older server, migration 49 not run) or none set: {} (the menu then opens on the Menu, as always).
function hfMenuHoursClean(o){
  var out={};
  if(!o||typeof o!=='object')return out;
  ['brunch','happy-hour'].forEach(function(k){
    var rows=Array.isArray(o[k])?o[k]:[],ok=[];
    rows.slice(0,6).forEach(function(r){
      if(!r||typeof r!=='object'||!Array.isArray(r.days))return;
      var days=r.days.filter(function(n){return Number.isInteger(n)&&n>=0&&n<=6;});
      var tm=/^([01]\d|2[0-3]):[0-5]\d$/;
      if(!days.length||!tm.test(String(r.from))||!(tm.test(String(r.to))||r.to==='24:00')||String(r.from)>=String(r.to))return;
      ok.push({days:days,from:String(r.from),to:String(r.to)});
    });
    if(ok.length)out[k]=ok;
  });
  return out;
}
// r72: which of the restaurant's menus are being served at this moment ('brunch', 'happy-hour'), in its own time zone.
function hfMenusNow(at){
  var h=HF_HOURS.menuHours||{},out=[],now=at||new Date(),day,hm;
  try{
    var p=new Intl.DateTimeFormat('en-US',{timeZone:HF_HOURS.tz||'America/New_York',weekday:'short',hour:'2-digit',minute:'2-digit',hourCycle:'h23'}).formatToParts(now);
    var g=function(t){var x=p.find(function(q){return q.type===t;});return x?x.value:'';};
    day=['Sun','Mon','Tue','Wed','Thu','Fri','Sat'].indexOf(g('weekday'));hm=g('hour').replace(/^24/,'00')+':'+g('minute');
  }catch(e){day=now.getDay();hm=('0'+now.getHours()).slice(-2)+':'+('0'+now.getMinutes()).slice(-2);}
  Object.keys(h).forEach(function(k){
    if(h[k].some(function(r){return r.days.indexOf(day)>=0&&hm>=r.from&&hm<r.to;}))out.push(k);
  });
  return out;
}
// r52 (Sebastian, 9 Nov): the restaurant's pages on social media (Settings → Social media), for the home page's
// Social button: { links:[{kind, url, label}] }, only the ones filled in. Missing (an older server, migration 36
// not run): null, and the button says "coming soon".
function hfSocialClean(s){
  if(!s||typeof s!=='object'||!Array.isArray(s.links))return null;
  var kinds={instagram:1,tiktok:1,facebook:1,google:1};
  return {links:s.links.filter(function(l){return l&&kinds[l.kind]&&typeof l.url==='string'&&/^https:\/\/[^\s<>"]+$/.test(l.url)&&l.url.length<=500;})
                       .map(function(l){return {kind:l.kind,url:l.url,label:typeof l.label==='string'?l.label.slice(0,80):''};})};
}
function hfHoursFetch(){
  fetch('/api/reservations',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({action:'hours',restaurantId:(window.HF_SITE&&HF_SITE.id)||1})})
    .then(function(r){return r.ok?r.json():null;})
    .then(hfHoursApply)
    .catch(function(){});
}
function hfHoursLoad(){
  if(HF_HOURS.asked)return;
  HF_HOURS.asked=true;
  try{
    var kept=JSON.parse(localStorage.getItem('hf_hours')||'null');
    if(kept&&Array.isArray(kept.rows)){
      HF_HOURS.rows=kept.rows;
      HF_HOURS.holidays=Array.isArray(kept.holidays)?kept.holidays:[];
      HF_HOURS.tz=typeof kept.tz==='string'?kept.tz:null;
      HF_HOURS.grade=HF_GRADES[kept.grade]?kept.grade:null;  // r34
      HF_HOURS.top=hfTopClean(kept.top);                     // r36
      HF_HOURS.caveOrder=hfOrderClean(kept.caveOrder);       // r40
      HF_HOURS.social=hfSocialClean(kept.social);            // r52
      HF_HOURS.pairings=kept.pairings!==false;               // 23 Nov
      HF_HOURS.design=hfDesignClean(kept.design);            // 23 Nov (migration 41)
      HF_HOURS.happyHour=hfHHClean(kept.happyHour);          // r58 (migration 42)
      HF_HOURS.brunch=hfHHClean(kept.brunch);                // r72 (migration 49)
      HF_HOURS.menuHours=hfMenuHoursClean(kept.menuHours);   // r72
      hfHoursFill();
    }
  }catch(e){}
  // r29: the Reservations page asks for the free times in its first line and
  // asks them to carry the hours too (window.hfHoursAsk is that answer). One
  // request instead of two, and the hours appear with the times. If that answer
  // does not carry them (an error, booking switched off), they are asked for here.
  var ride=window.hfHoursAsk;
  if(ride&&typeof ride.then==='function'){ride.then(function(d){if(!hfHoursApply(d))hfHoursFetch();});return;}
  hfHoursFetch();
}
(function(){
  function start(){if(document.querySelector('[data-hf-hours],[data-hf-grade]'))hfHoursLoad();}
  if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',start);else start();
})();

// ── OUR HOLIDAYS (r29, Sebastian 12 Oct, picture B) ──
// Under the hours, a button; tapping it opens the list of the coming holidays
// and special days in the same place, tapping again folds it. The list is the
// manager's (Reservations → Holidays and special days), like the hours: the
// server sends the coming ones and this page drops the ones that have passed
// since, by the restaurant's own date. No holidays coming, no button.
// Two kinds of element take part: data-hf-hol="btn" gets the button and
// data-hf-hol="panel" gets the list; they sit together (the footers) or apart
// (the Reservations top, where the list needs the room under the whole top).
var HF_HOL={open:false};
function hfHolToday(){
  try{return new Intl.DateTimeFormat('en-CA',{timeZone:HF_HOURS.tz||'America/New_York',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date());}
  catch(e){return new Date().toISOString().slice(0,10);}
}
function hfHolidays(){
  var today=hfHolToday(), out=[];
  (Array.isArray(HF_HOURS.holidays)?HF_HOURS.holidays:[]).forEach(function(h){
    if(h&&typeof h==='object'&&/^\d{4}-\d\d-\d\d$/.test(String(h.date))&&String(h.date)>=today)out.push(h);   // an odd or past row is skipped, never read
  });
  out.sort(function(a,b){return a.date<b.date?-1:a.date>b.date?1:0;});
  return out.slice(0,12);
}
// "2026-11-26" -> "Thu, Nov 26" (with the year when it is not this year's)
function hfHolDay(date,today){
  var p=date.split('-'), t=new Date(Date.UTC(Number(p[0]),Number(p[1])-1,Number(p[2])));
  var o={timeZone:'UTC',weekday:'short',month:'short',day:'numeric'};
  if(p[0]!==today.slice(0,4))o.year='numeric';
  try{return new Intl.DateTimeFormat('en-US',o).format(t);}catch(e){return date;}
}
var HF_HOL_CAL='<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3.5" y="5" width="17" height="15.5" rx="2.5"/><path d="M3.5 10h17M8 3v4M16 3v4"/></svg>';
var HF_HOL_CHEV='<svg class="hf-hol-chev" viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 9l6 6 6-6"/></svg>';
function hfHolHtml(part){
  var list=hfHolidays();
  if(!list.length)return '';
  if(part==='btn')return '<button type="button" class="hf-hol-btn'+(HF_HOL.open?' open':'')+'" aria-expanded="'+(HF_HOL.open?'true':'false')+'">'+HF_HOL_CAL+'<span>Our holidays</span>'+HF_HOL_CHEV+'</button>';
  if(part!=='panel')return '';
  var today=hfHolToday();
  var rows=list.map(function(h){
    var note=(typeof h.opens==='string'&&typeof h.closes==='string'&&h.opens&&h.closes)
      ?'Open '+hfClock(h.opens)+' \u2013 '+hfClock(h.closes):'Closed all day';
    return '<div class="hf-hol-row"><div class="hf-hol-day"><b>'+hfEsc(hfHolDay(h.date,today))+'</b>'
      +(h.reason?' \u00b7 '+hfEsc(String(h.reason)):'')+'</div><div class="hf-hol-note">'+hfEsc(note)+'</div></div>';
  }).join('');
  var rest=hfHoursLines(HF_HOURS.rows,'foot');
  return '<div class="hf-hol-panel" role="region" aria-label="Our holidays"'+(HF_HOL.open?'':' hidden')+'>'+rows
    +(rest.length?'<div class="hf-hol-rest">Every other day: '+rest.map(hfEsc).join(' \u00b7 ')+'</div>':'')+'</div>';
}
// open or folded, on every button and list of the page at once, without
// replacing them (a button the finger is on keeps its focus)
function hfHolApply(){
  var b=document.querySelectorAll('.hf-hol-btn'), p=document.querySelectorAll('.hf-hol-panel'), i;
  for(i=0;i<b.length;i++){b[i].setAttribute('aria-expanded',HF_HOL.open?'true':'false');b[i].classList.toggle('open',HF_HOL.open);}
  for(i=0;i<p.length;i++)p[i].hidden=!HF_HOL.open;
}
function hfHolFill(){
  var els=document.querySelectorAll('[data-hf-hol]');
  for(var i=0;i<els.length;i++){
    var html=hfHolHtml(els[i].getAttribute('data-hf-hol'));
    els[i].innerHTML=html;
    els[i].style.display=html?'':'none';
  }
  hfHolApply();
}
document.addEventListener('click',function(e){
  var t=e.target;
  if(!t||!t.closest)return;
  if(t.closest('.hf-hol-btn')){HF_HOL.open=!HF_HOL.open;hfHolApply();}
});

// ── MY INFORMATION (r30, Sebastian 12–13 Oct: picture A, everything on one page) ──
//
// Opened by tapping "Hi, Name (Handle)" in the corner menu. What the site keeps
// about the guest, and what they may change: the names, the email (kept once
// the 6-digit code sent to it is typed back), the phone (it is the login: a
// text with a code, and the current PIN), the birthday, the gender, the three
// promotion switches and the PIN. The handle never changes. The server checks
// all of it again (api/_lib/profile.js).
var HF_ME={data:null,busy:false,phoneTicket:null};
var HF_MONTHS=['January','February','March','April','May','June','July','August','September','October','November','December'];
function hfMeHtml(){
  var y=new Date().getFullYear(), years='', days='', months='';
  for(var i=y-13;i>=1920;i--)years+='<option value="'+i+'">'+i+'</option>';
  for(var d=1;d<=31;d++)days+='<option value="'+(d<10?'0':'')+d+'">'+d+'</option>';
  HF_MONTHS.forEach(function(m,k){months+='<option value="'+(k<9?'0':'')+(k+1)+'">'+m+'</option>';});
  return '<div class="t-overlay" id="me-modal" role="dialog" aria-modal="true" aria-labelledby="me-title">'
  +'<div class="t-box me-box">'
  +  '<div class="t-header"><h3 id="me-title">My information</h3><button type="button" class="t-close" aria-label="Close" onclick="closeMyInfo()">✕</button></div>'
  +  '<div class="t-body">'
  +   '<div class="me-loading" id="me-loading">Loading your information…</div>'
  +   '<div id="me-form" hidden>'
  +    '<div class="me-row">'
  +     '<div class="me-field"><label class="me-lbl" for="me-first">First name</label><input class="t-input" id="me-first" type="text" autocomplete="given-name" maxlength="60"></div>'
  +     '<div class="me-field"><label class="me-lbl" for="me-last">Last name</label><input class="t-input" id="me-last" type="text" autocomplete="family-name" maxlength="60"></div>'
  +    '</div>'
  +    '<label class="me-lbl" for="me-email">Email</label>'
  +    '<input class="t-input" id="me-email" type="email" autocomplete="email" maxlength="120" placeholder="you@email.com">'
  +    '<div class="t-hint">Your confirmations and QR codes go here. A new email gets a 6-digit code to check it is yours.</div>'
  +    '<div class="me-code" id="me-code" hidden><div class="me-code-q" id="me-code-q"></div>'
  +     '<input class="t-input t-input-code" id="me-email-code" type="text" inputmode="numeric" autocomplete="one-time-code" maxlength="6" placeholder="000000" aria-label="The 6-digit code"></div>'
  +    '<div class="me-lbl">Phone · you log in with it</div>'
  +    '<div class="me-phone"><span id="me-phone-now">—</span><button type="button" class="me-pill" id="me-phone-btn" onclick="hfMePhoneToggle()">Change</button></div>'
  +    '<div class="t-hint">A new number gets a text with a code first.</div>'
  +    '<div class="me-panel" id="me-phone-panel" hidden>'
  +     '<label class="me-lbl" for="me-phone-new">New number</label><input class="t-input" id="me-phone-new" type="tel" autocomplete="off" aria-label="New phone number (US)">'
  +     '<label class="me-lbl" for="me-phone-pin">Your current PIN</label><input class="t-input" id="me-phone-pin" type="password" maxlength="6" inputmode="numeric">'
  +     '<div class="me-code" id="me-phone-code-box" hidden><div class="me-code-q" id="me-phone-code-q"></div>'
  +      '<input class="t-input t-input-code" id="me-phone-code" type="text" inputmode="numeric" autocomplete="one-time-code" maxlength="4" placeholder="0000" aria-label="The 4-digit code"></div>'
  +     '<div class="t-err" id="me-phone-err"></div>'
  +     '<button type="button" class="t-btn-ghost" id="me-phone-go" onclick="hfMePhoneGo()">Send the code</button>'
  +    '</div>'
  +    '<div class="me-lbl">Date of birth</div>'
  +    '<div class="me-row me-dob"><select class="t-select" id="me-dob-m" aria-label="Month"><option value="">Month</option>'+months+'</select>'
  +     '<select class="t-select" id="me-dob-d" aria-label="Day"><option value="">Day</option>'+days+'</select>'
  +     '<select class="t-select" id="me-dob-y" aria-label="Year"><option value="">Year</option>'+years+'</select></div>'
  +    '<label class="me-lbl" for="me-gender">Gender</label>'
  +    '<select class="t-select" id="me-gender"><option value="">Select gender</option><option value="male">Male</option><option value="female">Female</option>'
  +     '<option value="non-binary">Non-binary</option><option value="other">Other</option></select>'
  +    '<div class="me-promos" role="group" aria-labelledby="me-promos-h">'
  +     '<div class="me-promos-h" id="me-promos-h">Promotions and special offers</div>'
  +     '<div class="me-promos-sub">Choose how you would like to hear from us. Turn all three off to receive none.</div>'
  +     hfMeSwitch('me-promo-web','On the website','Offers shown to you while you browse the site.')
  +     hfMeSwitch('me-promo-email','By email','Offers sent to your email address. You can turn this off at any time.')
  +     hfMeSwitch('me-promo-sms','By text message','By turning this on, you agree to receive recurring promotional text messages from The Hungry Fork at the number on your account. Consent is not a condition of purchase. Message frequency varies. Message and data rates may apply. Reply STOP to opt out, HELP for help.')
  +     '<div class="t-hint me-promo-note" id="me-promo-note" hidden></div>'
  +    '</div>'
  +    '<div class="me-pin"><span>PIN · ••••••</span><button type="button" class="me-pill" onclick="hfMePinToggle()">Change PIN</button></div>'
  +    '<div class="me-panel" id="me-pin-panel" hidden>'
  +     '<label class="me-lbl" for="me-pin-cur">Current PIN</label><input class="t-input" id="me-pin-cur" type="password" maxlength="6" inputmode="numeric">'
  +     '<label class="me-lbl" for="me-pin-new">New PIN</label><input class="t-input" id="me-pin-new" type="password" maxlength="6" inputmode="numeric">'
  +     '<label class="me-lbl" for="me-pin-new2">New PIN again</label><input class="t-input" id="me-pin-new2" type="password" maxlength="6" inputmode="numeric">'
  +     '<div class="t-err" id="me-pin-err"></div>'
  +     '<button type="button" class="t-btn-ghost" onclick="hfMePinSave(this)">Save the new PIN</button>'
  +    '</div>'
  +    '<div class="t-err" id="me-err"></div>'
  +    '<button type="button" class="t-btn" id="me-save" onclick="hfMeSave(this)">Save changes</button>'
  +    '<div class="me-foot" id="me-foot"></div>'
  +   '</div>'
  +  '</div>'
  +'</div></div>';
}
function hfMeSwitch(id,label,sub){
  return '<label class="me-switch" for="'+id+'"><span class="me-switch-text"><b>'+label+'</b><small>'+sub+'</small></span>'
    +'<input type="checkbox" role="switch" id="'+id+'"><span class="me-switch-ui" aria-hidden="true"></span></label>';
}
(function(){
  var host=document.createElement('div');
  host.innerHTML=hfMeHtml();
  while(host.firstChild)document.body.appendChild(host.firstChild);
  hfPinBoxes(['me-pin-cur','me-pin-new','me-pin-new2','me-phone-pin']);
  hfPhoneBox(document.getElementById('me-phone-new'));
  ['me-email-code','me-phone-code'].forEach(function(id){
    var b=document.getElementById(id);
    if(b)b.addEventListener('input',function(){var d=b.value.replace(/\D/g,'').slice(0,Number(b.getAttribute('maxlength'))||6);if(b.value!==d)b.value=d;});
  });
  var e=document.getElementById('me-email');
  if(e)e.addEventListener('input',function(){hfMeEmailState();});
})();
function hfMeEl(id){return document.getElementById(id);}
function hfMeSay(id,text){var el=hfMeEl(id);if(!el)return;el.textContent=text||'';el.style.display=text?'block':'none';}
// "+15185540137" → "+1 (518) 554-0137"
function hfMePhoneShow(p){var d=hfPhoneTen(p);return d.length===10?'+1 '+hfPhoneShape(d):String(p||'');}
async function hfMeApi(body){
  var res=await fetch('/api/reservations',{method:'POST',headers:{'Content-Type':'application/json','Authorization':'Bearer '+currentSession},body:JSON.stringify(body)});
  var data={};try{data=await res.json();}catch(e){}
  if(!res.ok){var err=new Error(data.error||'Something went wrong. Please try again.');err.status=res.status;err.data=data;throw err;}
  return data;
}
function openMyInfo(){
  if(!currentTaster||!currentSession){openTasterModal();return;}
  closeCornerMenu();
  var m=hfMeEl('me-modal');
  if(!m)return;
  m.classList.add('open');
  hfMeEl('me-form').hidden=true;
  hfMeEl('me-loading').hidden=false;
  hfMeEl('me-loading').textContent='Loading your information…';
  ['me-err','me-pin-err','me-phone-err'].forEach(function(id){hfMeSay(id,'');});
  hfMeEl('me-code').hidden=true;hfMeEl('me-email-code').value='';
  hfMeEl('me-pin-panel').hidden=true;hfMeEl('me-phone-panel').hidden=true;
  hfMeLoad();
}
function closeMyInfo(){var m=hfMeEl('me-modal');if(m)m.classList.remove('open');}
async function hfMeLoad(){
  try{
    var d=await hfMeApi({action:'me'});
    hfMeFill(d);
    hfMeEl('me-loading').hidden=true;
    hfMeEl('me-form').hidden=false;
  }catch(e){
    hfMeEl('me-loading').textContent=e.status===401?'Your session has ended. Log out and in again.':e.message;
  }
}
function hfMeFill(d){
  HF_ME.data=d.me;
  var me=d.me;
  hfMeEl('me-first').value=me.firstName||'';
  hfMeEl('me-last').value=me.lastName||'';
  hfMeEl('me-email').value=me.email||'';
  hfMeEl('me-phone-now').textContent=hfMePhoneShow(me.phone);
  var b=/^(\d{4})-(\d{2})-(\d{2})$/.exec(me.birthday||'');
  hfMeEl('me-dob-y').value=b?b[1]:'';hfMeEl('me-dob-m').value=b?b[2]:'';hfMeEl('me-dob-d').value=b?b[3]:'';
  hfMeEl('me-gender').value=me.gender||'';
  hfMeEl('me-promo-web').checked=!!me.promoWeb;
  hfMeEl('me-promo-email').checked=!!me.promoEmail;
  hfMeEl('me-promo-sms').checked=!!me.promoSms;
  ['me-promo-email','me-promo-sms'].forEach(function(id){hfMeEl(id).disabled=!me.promoReady;});
  hfMeEl('me-foot').textContent=(me.memberSince?'Member since '+me.memberSince:'')+(me.handle?(me.memberSince?' · ':'')+me.handle:'');
  hfMeEmailState();
  if(d.taster&&currentSession)saveSession(Object.assign({},currentTaster||{},d.taster),currentSession);
}
// Offers by email need an address: without one the switch says so.
function hfMeEmailState(){
  var has=!!hfMeEl('me-email').value.trim(), note=hfMeEl('me-promo-note');
  if(!HF_ME.data)return;
  if(!HF_ME.data.promoReady){note.hidden=false;note.textContent='Offers by email and by text message can be chosen after the next update of the site.';return;}
  note.hidden=has;note.textContent=has?'':'Add your email above to get offers by email.';
}
async function hfMeSave(btn){
  hfMeSay('me-err','');
  var y=hfMeEl('me-dob-y').value,m=hfMeEl('me-dob-m').value,dd=hfMeEl('me-dob-d').value;
  if((y||m||dd)&&!(y&&m&&dd)){hfMeSay('me-err','Please choose the month, the day and the year of your birthday.');return;}
  var body={action:'me_save',firstName:hfMeEl('me-first').value,lastName:hfMeEl('me-last').value,
    birthday:y&&m&&dd?y+'-'+m+'-'+dd:'',gender:hfMeEl('me-gender').value,email:hfMeEl('me-email').value.trim(),
    promoWeb:hfMeEl('me-promo-web').checked,promoEmail:hfMeEl('me-promo-email').checked,promoSms:hfMeEl('me-promo-sms').checked};
  var code=hfMeEl('me-email-code').value.trim();
  if(!hfMeEl('me-code').hidden&&code)body.emailCode=code;
  btn.disabled=true;btn.textContent='Saving…';
  try{
    var d=await hfMeApi(body);
    hfMeFill(d);
    if(d.emailPending){
      hfMeEl('me-email').value=d.emailPending;
      hfMeEl('me-code-q').textContent=d.message||('We sent a 6-digit code to '+d.emailPending+'. Type it here, then Save changes.');
      hfMeEl('me-code').hidden=false;hfMeEl('me-email-code').value='';
      try{hfMeEl('me-email-code').focus();}catch(e){}
    }else{
      hfMeEl('me-code').hidden=true;hfMeEl('me-email-code').value='';
      if(d.note){var n=hfMeEl('me-promo-note');n.hidden=false;n.textContent=d.note;}
    }
  }catch(e){
    if(e.data&&e.data.saved&&e.data.me)hfMeFill(e.data);
    hfMeSay('me-err',e.message);
    var f=e.data&&e.data.field?{firstName:'me-first',lastName:'me-last',email:'me-email',emailCode:'me-email-code',birthday:'me-dob-m',gender:'me-gender'}[e.data.field]:null;
    if(f&&hfMeEl(f))try{hfMeEl(f).focus();}catch(x){}
  }
  btn.disabled=false;btn.textContent='Save changes';
}
function hfMePinToggle(){var p=hfMeEl('me-pin-panel');p.hidden=!p.hidden;hfMeSay('me-pin-err','');if(!p.hidden)try{hfMeEl('me-pin-cur').focus();}catch(e){}}
async function hfMePinSave(btn){
  var cur=hfMeEl('me-pin-cur').value,a=hfMeEl('me-pin-new').value,b=hfMeEl('me-pin-new2').value;
  hfMeSay('me-pin-err','');
  if(cur.length!==6){hfMeSay('me-pin-err','Type your current 6-digit PIN.');return;}
  if(a.length!==6||a!==b){hfMeSay('me-pin-err','The new PIN must be 6 digits, the same twice.');return;}
  btn.disabled=true;
  try{
    var d=await hfMeApi({action:'me_pin',currentPin:cur,newPin:a});
    ['me-pin-cur','me-pin-new','me-pin-new2'].forEach(function(id){hfMeEl(id).value='';});
    hfMeEl('me-pin-panel').hidden=true;
  }catch(e){hfMeSay('me-pin-err',e.message);}
  btn.disabled=false;
}
function hfMePhoneToggle(){
  var p=hfMeEl('me-phone-panel');p.hidden=!p.hidden;
  HF_ME.phoneTicket=null;hfMeEl('me-phone-code-box').hidden=true;hfMeEl('me-phone-code').value='';
  hfMeEl('me-phone-go').textContent='Send the code';hfMeSay('me-phone-err','');
  hfMeEl('me-phone-btn').textContent=p.hidden?'Change':'Cancel';
  if(!p.hidden)try{hfMeEl('me-phone-new').focus();}catch(e){}
}
// Two steps on one button: send the code to the new number, then check it and
// move the account to it (with the current PIN, asked once and sent with both).
async function hfMePhoneGo(){
  var btn=hfMeEl('me-phone-go'), num=hfMeEl('me-phone-new').value, pin=hfMeEl('me-phone-pin').value;
  hfMeSay('me-phone-err','');
  if(!hfPhoneFull('me-phone-new')){hfMeSay('me-phone-err','Please type the 10 digits of the new number.');return;}
  if(pin.length!==6){hfMeSay('me-phone-err','Type your current 6-digit PIN.');return;}
  btn.disabled=true;
  try{
    if(hfMeEl('me-phone-code-box').hidden){
      btn.textContent='Sending…';
      var res=await fetch('/api/send-otp',{method:'POST',headers:{'Content-Type':'application/json','Authorization':'Bearer '+currentSession},body:JSON.stringify({phone:num,purpose:'change',currentPin:pin})});
      var d=await res.json().catch(function(){return {};});
      if(!res.ok||!d.success)throw new Error(d.error||'Could not send the code.');
      hfMeEl('me-phone-code-q').textContent='We sent a 4-digit code to +1 '+num+'. Type it here.';
      hfMeEl('me-phone-code-box').hidden=false;
      try{hfMeEl('me-phone-code').focus();}catch(e){}
      btn.textContent='Confirm the new number';
    }else{
      var code=hfMeEl('me-phone-code').value;
      if(code.length!==4)throw new Error('Type the 4-digit code from the text message.');
      btn.textContent='Checking…';
      var r2=await fetch('/api/verify-otp',{method:'POST',headers:{'Content-Type':'application/json','Authorization':'Bearer '+currentSession},body:JSON.stringify({phone:num,code:code,purpose:'change'})});
      var v=await r2.json().catch(function(){return {};});
      if(!r2.ok||!v.verificationTicket)throw new Error(v.error||'That code is not right.');
      var done=await hfMeApi({action:'me_phone',verificationTicket:v.verificationTicket,currentPin:pin});
      hfMeFill(done);
      ['me-phone-new','me-phone-pin','me-phone-code'].forEach(function(id){hfMeEl(id).value='';});
      hfPhonePaint(hfMeEl('me-phone-new'));
      hfMeEl('me-phone-panel').hidden=true;hfMeEl('me-phone-btn').textContent='Change';hfMeEl('me-phone-code-box').hidden=true;
      btn.textContent='Send the code';
    }
  }catch(e){
    hfMeSay('me-phone-err',e.message);
    btn.textContent=hfMeEl('me-phone-code-box').hidden?'Send the code':'Confirm the new number';
  }
  btn.disabled=false;
}
document.addEventListener('keydown',function(e){if(e.key==='Escape')closeMyInfo();});
document.addEventListener('click',function(e){var m=hfMeEl('me-modal');if(m&&e.target===m)closeMyInfo();});
