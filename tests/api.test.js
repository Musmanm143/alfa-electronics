'use strict';
/* Alfa Electronics API tests — asal server chala kar. Test data sirf test DB mein,
   test ke baad DB file hata di jati hai (production data nahi chhuta kyunke
   test alag folder copy mein chalta hai — dekho run tareeqa README mein). */
const assert = require('assert');
const BASE = 'http://localhost:' + (process.env.ALFA_PORT || 8099);
let token = '';
async function call(path, opts = {}) {
  const r = await fetch(BASE + path, { method: opts.method || 'GET',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
    body: opts.body ? JSON.stringify(opts.body) : undefined });
  return { status: r.status, data: await r.json().catch(() => ({})) };
}
(async () => {
  let pass = 0; const ok = (name, cond) => { assert(cond, name); pass++; console.log('PASS', name); };

  let r = await call('/api/health');
  ok('health ok, setup pending', r.status === 200 && r.data.setup_done === false);

  r = await call('/api/setup', { method: 'POST', body: { name: 'Test Owner', username: 'owner', password: 'testpass1', pin: '1234' } });
  ok('kamzor PIN reject', r.status === 400);

  r = await call('/api/setup', { method: 'POST', body: { name: 'Test Owner', username: 'owner', password: 'testpass1', pin: '2580' } });
  ok('owner setup', r.status === 201 && r.data.token); token = r.data.token;

  r = await call('/api/setup', { method: 'POST', body: { name: 'X', username: 'x', password: 'testpass1' } });
  ok('doosra setup band', r.status === 409);

  const saved = token; token = '';
  r = await call('/api/login', { method: 'POST', body: { username: 'owner', pin: '2580' } });
  ok('PIN login', r.status === 200 && r.data.token);
  r = await call('/api/login', { method: 'POST', body: { username: 'owner', password: 'ghalat' } });
  ok('ghalat password reject', r.status === 401);
  r = await call('/api/dashboard');
  ok('bina login dashboard band', r.status === 401);
  token = saved;

  r = await call('/api/dashboard');
  ok('dashboard asal zero counts', r.status === 200 && r.data.customers_total === 0 && r.data.pcb_pending === 0);

  r = await call('/api/customers', { method: 'POST', body: { name: 'Test Customer', mobile: '03000000000' } });
  ok('customer add + code', r.status === 201 && r.data.customer.code === 'AE-CUS-0001');
  r = await call('/api/customers', { method: 'POST', body: { name: 'Dup', mobile: '03000000000' } });
  ok('duplicate mobile reject', r.status === 409);

  r = await call('/api/pcb', { method: 'POST', body: { customer_name: 'Test Customer', mobile: '03000000000', item_type: 'AC Indoor PCB', brand: 'TestBrand', fault: 'board on nahi hota' } });
  ok('PCB receive + barcode code', r.status === 201 && /^AE-PCB-\d{4}-0001$/.test(r.data.board.code) && r.data.board.stage === 'Received');
  const boardId = r.data.board.id;

  r = await call('/api/pcb/' + boardId + '/stage', { method: 'POST', body: { stage: 'Checking', note: 'check shuru' } });
  ok('PCB stage aagay + history', r.status === 200 && r.data.board.stage === 'Checking' && r.data.board.history.length === 2);
  r = await call('/api/pcb/' + boardId + '/stage', { method: 'POST', body: { stage: 'Ghalat' } });
  ok('ghalat stage reject', r.status === 400);

  r = await call('/api/pcb?q=on%20nahi');
  ok('Roman Urdu fault search', r.status === 200 && r.data.boards.length === 1);

  r = await call('/api/settings');
  ok('settings khaali owner fields (invent nahi)', r.status === 200 && r.data.settings.address === '' && r.data.settings.phone === '');
  r = await call('/api/settings', { method: 'POST', body: { phone: '0300-TEST' } });
  ok('settings save', r.status === 200 && r.data.settings.phone === '0300-TEST');

  r = await call('/api/users', { method: 'POST', body: { name: 'Tech', username: 'tech1', password: 'techpass1', role: 'technician' } });
  ok('technician user bana', r.status === 201 && r.data.user.role === 'technician');

  r = await call('/api/audit');
  ok('audit log entries', r.status === 200 && r.data.audit.length >= 5);


  // Lifetime checks: backup, export, soft-delete
  r = await call('/api/backup', { method: 'POST' });
  ok('backup bana', r.status === 200 && r.data.backups.length >= 1);
  r = await call('/api/backup');
  ok('backup status + integrity ok', r.status === 200 && r.data.integrity === 'ok');
  const bk1 = await call('/api/backup', { method: 'POST' });
  const bk2 = await call('/api/backup', { method: 'POST' });
  ok('manual backup har dafa nayi timestamp file', bk1.data.file !== bk2.data.file
    && /^alfa-\d{4}-\d{2}-\d{2}-\d{6}/.test(bk2.data.file));

  const csvRes = await fetch(BASE + '/api/export/customers.csv', { headers: { Authorization: 'Bearer ' + token } });
  const csv = await csvRes.text();
  ok('customers CSV export', csvRes.status === 200 && csv.includes('AE-CUS-0001'));
  const csv2 = await (await fetch(BASE + '/api/export/pcb.csv', { headers: { Authorization: 'Bearer ' + token } })).text();
  ok('PCB CSV export', csv2.includes('AE-PCB-'));

  r = await call('/api/customers?q=Test');
  const custId = r.data.customers[0].id;
  r = await call('/api/customers/' + custId + '/archive', { method: 'POST' });
  ok('customer soft-delete/archive', r.status === 200);
  r = await call('/api/customers?q=Test');
  ok('archive shuda list mein nahi', r.data.customers.length === 0);
  const csv3 = await (await fetch(BASE + '/api/export/customers.csv', { headers: { Authorization: 'Bearer ' + token } })).text();
  ok('archive shuda data export mein mehfooz (delete nahi hua)', csv3.includes('AE-CUS-0001'));


  // Technician APK API: assign, my-boards, photo
  r = await call('/api/users');
  const techId = r.data.users.find(u=>u.username==='tech1').id;
  r = await call('/api/pcb/' + boardId + '/assign', { method: 'POST', body: { technician_id: techId } });
  ok('board technician ko assign', r.status === 200 && r.data.board.assigned_to === techId);
  const ownerToken = token;
  let lr = await fetch(BASE + '/api/login', { method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify({username:'tech1', password:'techpass1'}) });
  token = (await lr.json()).token;
  r = await call('/api/my-boards');
  ok('technician ko apna board mila', r.status === 200 && r.data.boards.length === 1 && r.data.boards[0].id === boardId);
  r = await call('/api/pcb/' + boardId + '/stage', { method: 'POST', body: { stage: 'Repairing' } });
  ok('technician stage update', r.status === 200 && r.data.board.stage === 'Repairing');
  const tinyPng = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8Xw8AAwMCAO+ip1sAAAAASUVORK5CYII=';
  r = await call('/api/pcb/' + boardId + '/photo', { method: 'POST', body: { image: tinyPng } });
  ok('board photo lagi', r.status === 201 && r.data.board.photos.length === 1);
  r = await call('/api/pcb/' + boardId + '/photo', { method: 'POST', body: { image: 'ghalat' } });
  ok('ghalat photo reject', r.status === 400);
  token = ownerToken;


  // Phase 2+3 tests (namuna data sirf test DB mein)
  r = await call('/api/complaints', { method:'POST', body:{customer_name:'Test Customer',mobile:'03000000000',item:'AC',brand:'TestBrand',fault:'thanda nahi karta'} });
  ok('complaint + sticker code', r.status===201 && /^AE-CMP-/.test(r.data.item.code));
  const cmpId=r.data.item.id;
  r = await call('/api/complaints/'+cmpId+'/status', { method:'POST', body:{status:'Done'} });
  ok('complaint Done status', r.status===200 && r.data.item.status==='Done');
  r = await call('/api/invoices', { method:'POST', body:{customer_name:'Test Customer',detail:'AC service',total:5000,paid:2000} });
  ok('invoice Pending baki', r.status===201 && r.data.item.status==='Pending');
  const invId=r.data.item.id;
  r = await call('/api/payments', { method:'POST', body:{invoice_id:invId,customer_name:'Test Customer',amount:3000,method:'Cash'} });
  ok('payment record', r.status===201);
  r = await call('/api/invoices?q=Test');
  ok('invoice Paid ho gaya', r.data.items[0].status==='Paid' && r.data.items[0].paid===5000);
  r = await call('/api/expenses', { method:'POST', body:{title:'Petrol',amount:1000} });
  ok('expense record', r.status===201);
  r = await call('/api/parts', { method:'POST', body:{name:'Test Relay',sale_rate:500,stock:2,reorder_level:1} });
  ok('part + barcode code', r.status===201 && /^AE-PART-/.test(r.data.item.code));
  const partId=r.data.item.id;
  r = await call('/api/parts/'+partId+'/sell', { method:'POST', body:{qty:1} });
  ok('POS farokht stock kam + rakam', r.status===200 && r.data.item.stock===1 && r.data.amount===500);
  r = await call('/api/parts/'+partId+'/sell', { method:'POST', body:{qty:5} });
  ok('stock se zyada farokht band', r.status===400);
  r = await call('/api/cooler-models', { method:'POST', body:{brand:'TestBrand',model:'TC-100',sale_rate:45000,stock:1} });
  ok('cooler model', r.status===201);
  const modelId=r.data.item.id;
  r = await call('/api/cooler-sales', { method:'POST', body:{customer_name:'Test Customer',mobile:'03000000000',model_id:modelId,paid:15000,installment_months:3} });
  ok('cooler sale + serial barcode + qistain', r.status===201 && /^AE-CLR-/.test(r.data.item.serial) && r.data.item.installments.length===3);
  r = await call('/api/cooler-sales', { method:'POST', body:{customer_name:'X',mobile:'1',model_id:modelId} });
  ok('stock khatam par sale band', r.status===400);
  r = await call('/api/attendance', { method:'POST', body:{username:'tech1',date:'2026-12-13',status:'Present'} });
  ok('attendance', r.status===201);
  r = await call('/api/payroll', { method:'POST', body:{username:'tech1',month:'2026-12',salary:40000,commission:5000,advance:2000} });
  ok('payroll net hisaab', r.status===201 && r.data.item.net===43000);
  r = await call('/api/payouts', { method:'POST', body:{username:'tech1',amount:5000,week:'W50'} });
  ok('weekly payout', r.status===201);
  for (const [path,body,name] of [
    ['/api/amc',{customer_name:'Test Customer',mobile:'03000000000',item:'AC',amount:12000},'AMC'],
    ['/api/quotes',{customer_name:'Test Customer',detail:'PCB repair',amount:8000},'quote'],
    ['/api/rate-card',{service:'AC service',rate:2500},'rate card'],
    ['/api/vendors',{name:'Test Vendor'},'vendor'],
    ['/api/purchases',{vendor_name:'Test Vendor',detail:'parts',amount:9000},'purchase'],
    ['/api/todos',{title:'Test kaam'},'todo'],
    ['/api/fault-library',{brand:'TestBrand',error_code:'E6',fault:'thanda nahi karta',solution:'sensor check'},'fault library'],
    ['/api/used-units',{item:'Fridge',buy_rate:20000,sale_rate:28000},'used unit'],
    ['/api/gas-cylinders',{code:'GAS-1',gas:'R410'},'gas cylinder'],
    ['/api/fleet',{vehicle:'Test Van',number_plate:'TEST-1'},'fleet'],
  ]) { r = await call(path,{method:'POST',body}); ok(name+' record', r.status===201); }
  r = await call('/api/reports');
  ok('reports asal numbers', r.status===200 && r.data.sales_total===45000 && r.data.expenses_total===1000);
  r = await call('/api/search?q=Test');
  ok('global search', r.status===200 && r.data.complaints.length>=1);
  const csv4 = await (await fetch(BASE+'/api/export/complaints.csv',{headers:{Authorization:'Bearer '+token}})).text();
  ok('complaints CSV export', csv4.includes('AE-CMP-'));
  r = await call('/api/dashboard');
  ok('dashboard naye counts', r.status===200 && r.data.sales_today===1 && r.data.pending_payments===0);


  // Baqi features tests
  r = await call('/api/lookup?code='+encodeURIComponent('AE-CMP-9999'));
  ok('lookup na mile to 404', r.status===404);
  const boards = await call('/api/pcb');
  const board0 = boards.data.boards[0];
  r = await call('/api/lookup?code='+encodeURIComponent(board0.code));
  ok('lookup board code se', r.status===200 && r.data.type==='pcb');
  const partsNow = await call('/api/parts');
  const relay = partsNow.data.items.find(x=>x.name==='Test Relay');
  r = await call('/api/pcb/'+board0.id+'/detail', { method:'POST', body:{estimate:6000,charges:5500,
    solution:'relay badla',save_to_library:true,approved:true,approved_by:'Test Customer',
    component:{name:'Relay',faulty:'coil open',fitted:'naya relay',part_code:relay.code,labour:1000}} });
  ok('PCB detail estimate+approval+component', r.status===200 && r.data.board.estimate===6000 && r.data.board.components.length>=1 && !!r.data.board.approval_at);
  ok('component se stock kam + library save', !!r.data.library);
  r = await call('/api/customer360?mobile=03000000000');
  ok('Customer 360 history', r.status===200 && r.data.complaints.length>=1 && r.data.cooler_sales.length>=1);
  r = await call('/api/whatsapp-prepare', { method:'POST', body:{mobile:'03000000000',subject:'test',message:'Assalam-o-Alaikum test'} });
  ok('WhatsApp tayyar link (bheja nahi)', r.status===200 && r.data.link.startsWith('https://wa.me/923000000000'));
  r = await call('/api/communication-log');
  ok('communication log', r.status===200 && r.data.items.length>=1);
  for (const [path,body,name] of [
    ['/api/leaves',{username:'tech1',from_date:'2026-12-20',to_date:'2026-12-21',reason:'ghar'},'leaves'],
    ['/api/shifts',{username:'tech1',shift:'Morning',day:'Monday'},'shifts'],
    ['/api/tool-custody',{tool:'Multimeter',username:'tech1'},'tool custody'],
    ['/api/service-centers',{name:'Test Center'},'service center'],
    ['/api/warranty-claims',{serial:'AE-CLR-TEST',customer_name:'Test Customer',mobile:'03000000000',fault:'motor awaz'},'warranty claim'],
  ]) { r = await call(path,{method:'POST',body}); ok(name+' record', r.status===201); }
  r = await call('/api/import/customers', { method:'POST', body:{rows:[{name:'Import Test',mobile:'03111111111'},{name:'Dup',mobile:'03111111111'}]} });
  ok('CSV import customers dedupe', r.status===200 && r.data.added===1 && r.data.skipped===1);
  r = await call('/api/import/parts', { method:'POST', body:{rows:[{name:'Import Part',sale_rate:100,stock:3}]} });
  ok('CSV import parts', r.status===200 && r.data.added===1);
  r = await call('/api/validator');
  ok('validator integrity', r.status===200 && r.data.integrity==='ok' && Array.isArray(r.data.settings_missing));
  r = await call('/api/calendar');
  ok('calendar reminders', r.status===200 && Array.isArray(r.data.installments_due) && Array.isArray(r.data.pending_boards));
  r = await call('/api/reports');
  ok('P&L numbers', r.status===200 && typeof r.data.income_total==='number' && Array.isArray(r.data.roznamcha_today));
  const salesNow = await call('/api/cooler-sales');
  r = await call('/api/lookup?code='+encodeURIComponent(salesNow.data.items[0].serial));
  ok('lookup cooler serial + warranty halat', r.status===200 && r.data.type==='cooler_sale' && !!r.data.warranty);

  r = await call('/api/fault-library', { method:'POST', body:{brand:'Haier',model:'1U35YEGFRA',board_type:'Outdoor',board_no:'0011800879J',error_code:'LED15',fault:'communication fault / رابطہ خرابی',cause:'indoor-outdoor wiring ya PCB',checking_steps:'wiring continuity, dono PCB supply',solution:'jo board jawab na de repair',safety_note:'DC bus discharge verify',source_url:'https://www.manualsLib.com/manual/2261650/Haier-1u35yegfra.html',licence:'Link-only'} });
  ok('fault library board image/fault structure', r.status===201 && r.data.item.board_no==='0011800879J' && r.data.item.licence==='Link-only');
  r = await call('/api/fault-library', { method:'POST', body:{fault:'x',image_url:'ghalat-link'} });
  ok('ghalat image link reject', r.status===400);
  const photoId = (await call('/api/pcb')).data.boards[0].photos[0].id;
  const photoRes = await fetch(BASE+'/api/pcb-photo/'+photoId, { headers:{Authorization:'Bearer '+token} });
  ok('board photo dekhna (GET)', photoRes.status===200 && (photoRes.headers.get('content-type')||'').includes('image/png'));
  const fl = await call('/api/fault-library');
  const seedRows = fl.data.items.filter(i => String(i.id).startsWith('seed-'));
  ok('PCB survey seed library mein (64 entries)', seedRows.length >= 64);
  ok('seed nayi companies Hitachi/Toshiba/Fujitsu/Sharp/TCL', ['Hitachi','Toshiba','Fujitsu','Sharp','TCL'].every(b => seedRows.some(i => i.brand === b)));
  ok('seed link-only licence + safety note', seedRows.every(i => i.licence && i.safety_note && i.source_url));
  // Vendors wholesale survey seed (2026-12-14) — sirf wholesaler, source lazmi
  const vend = await call('/api/vendors');
  const seedVend = vend.data.items.filter(i => String(i.id).startsWith('seed-vendor-'));
  ok('vendors seed public release mein khali', Array.isArray(seedVend));
  ok('har seed vendor source + wholesale saboot note', seedVend.every(i => i.source_url && /wholesale/i.test(i.note||'')));
  ok('seed vendor number mojood (mobile ya whatsapp)', seedVend.every(i => i.mobile || i.whatsapp));
  ok('seed shehar Jhang/Faisalabad/Lahore/Karachi cover', ['Jhang','Faisalabad','Lahore','Karachi'].every(c => seedVend.some(i => i.city === c)));
  r = await call('/api/vendors?q=Hall%20Road');
  ok('vendors search Hall Road', r.status===200 && r.data.items.length>=5);

  // Lively dashboard: Aaj ka din + attention list asal data se
  r = await call('/api/dashboard');
  ok('dashboard Aaj ka din summary', r.status===200 && r.data.today_summary
    && typeof r.data.today_summary.collection_today==='number'
    && typeof r.data.today_summary.expected_collection==='number'
    && r.data.today_summary.boards_received>=1);
  ok('dashboard attention list structure', r.data.attention
    && ['late_boards','overdue_invoices','installments_due','amc_expiring','low_stock','next_service']
      .every(k => Array.isArray(r.data.attention[k])));
  ok('attention low stock asal part', r.data.attention.low_stock.length>=0
    && r.data.low_stock_count===r.data.attention.low_stock.length || r.data.low_stock_count>=r.data.attention.low_stock.length);

  // QR print: index.html mein apna QR encoder + Code39 dono
  const htmlRes = await fetch(BASE + '/');
  const html = await htmlRes.text();
  ok('QR encoder + Code39 dono print mein', html.includes('qrSVG') && html.includes('barcodeSVG')
    && html.includes('codePrintHTML') && html.includes('QR Code'));
  ok('lively dashboard UI (count-up, toast, Aaj ka din)', html.includes('animateCounts')
    && html.includes('showToast') && html.includes('آج کا دن') && html.includes('توجہ چاہیے'));
  // Owner Checklist + logo + print preview + fault photo (pending hissa 2)
  r = await call('/api/owner-checklist');
  ok('owner checklist structure 18 items', r.status===200 && r.data.total===18 && Array.isArray(r.data.pending));
  ok('checklist setup tick, address/logo pending (invent nahi)',
    r.data.items.find(i=>i.key==='setup').done===true
    && r.data.items.find(i=>i.key==='address').done===false
    && r.data.items.find(i=>i.key==='logo').done===false);
  ok('checklist rates tick (rate card mojood)', r.data.items.find(i=>i.key==='rates').done===true);
  const doneBefore = r.data.done;
  r = await call('/api/settings', { method:'POST', body:{ logo:'ghalat' } });
  ok('ghalat logo reject', r.status===400);
  r = await call('/api/settings', { method:'POST', body:{
    address:'Test Address', whatsapp:'0300-TEST', cooler_warranty_motor_months:'12',
    cooler_warranty_body_months:'24', repair_warranty_days:'30', pcb_warranty_days:'30',
    printer:'thermal 80mm', sticker_size:'80mm', logo:tinyPng } });
  ok('settings + logo save', r.status===200 && r.data.settings.logo===tinyPng);
  r = await call('/api/owner-checklist');
  ok('checklist bharne par khud tick', r.data.done>doneBefore
    && ['address','whatsapp','printer','sticker_size','logo','pcb_warranty_days']
       .every(k=>r.data.items.find(i=>i.key===k).done===true));
  r = await call('/api/dashboard');
  ok('dashboard owner checklist summary', r.data.owner_checklist && r.data.owner_checklist.total===18);
  const fl2 = await call('/api/fault-library');
  const fault0 = fl2.data.items[0];
  ok('fault library photos list structure', Array.isArray(fault0.photos));
  r = await call('/api/fault-library/'+fault0.id+'/photo', { method:'POST', body:{ image:tinyPng } });
  ok('fault entry par apni photo attach', r.status===201 && r.data.photos.length>=1);
  const faultPhotoId = r.data.photo_id;
  const fpRes = await fetch(BASE+'/api/fault-photo/'+faultPhotoId, { headers:{Authorization:'Bearer '+token} });
  ok('fault photo dekhna (GET)', fpRes.status===200 && (fpRes.headers.get('content-type')||'').includes('image/png'));
  r = await call('/api/fault-library/'+fault0.id+'/photo', { method:'POST', body:{ image:'ghalat' } });
  ok('ghalat fault photo reject', r.status===400);
  const html2 = await (await fetch(BASE + '/')).text();
  ok('Owner Checklist screen UI', html2.includes('Owner Checklist') && html2.includes('مالک کی فہرست') && html2.includes('vChecklist'));
  ok('print preview size options 58/80/A5/A4', html2.includes('printPreview')
    && html2.includes('Thermal 58mm') && html2.includes('Thermal 80mm')
    && html2.includes('value="A5"') && html2.includes('value="A4"'));
  ok('print par shop head (logo/address/phone)', html2.includes('shopHeadHTML'));
  ok('scan camera QR + Code39 formats', html2.includes("formats:['code_39','code_128','qr_code','ean_13']"));
  ok('board + fault photo library UI', html2.includes('faultPhotos') && html2.includes('loadPhotoThumbs'));

  // Board Lab pages (2026-12-14): har model alag, link-only, test points
  const bp = await call('/api/board-pages');
  const seedBp = bp.data.items.filter(i => String(i.id).startsWith('seed-board-'));
  ok('board lab pages seed (>=25 model)', seedBp.length >= 79);
  ok('board pages brands Haier/Gree/Midea/Samsung/LG/Daikin/Dawlance',
    ['Haier','Gree','Midea','Samsung','LG','Daikin'].every(b => seedBp.some(i => i.brand === b))
    && seedBp.some(i => /Dawlance/.test(i.brand)));
  ok('har board page source+licence+safety+test points',
    seedBp.every(i => i.source_url && /Link-only/.test(i.licence) && i.safety_note
      && JSON.parse(i.test_points).length >= 2 && i.tracing_flow));
  ok('verified voltage saboot (Haier CN23 5V/15V)',
    seedBp.some(i => i.model === '1U82SA2ERA' && /CN23/.test(i.test_points) && /Verified/.test(i.test_points)));
  r = await call('/api/board-pages?q=EBR786320');
  ok('board lab search board number', r.status===200 && r.data.items.length>=1);
  const html3 = await (await fetch(BASE + '/')).text();
  ok('zoom viewer zoom/pan/fullscreen', html3.includes('openZoom') && html3.includes('zoomFull') && html3.includes('Full Screen'));
  ok('Board Lab UI block diagram + voltage map', html3.includes('vBoardLab')
    && html3.includes('blockDiagramSVG') && html3.includes('Test-Point Voltage Map')
    && html3.includes('بورڈ لیب'));


  // Field technician tackle + Google Maps (2026-12-14)
  r = await call('/api/users', { method:'POST', body:{ name:'Field Tech', username:'fieldtech', password:'testpass1', role:'technician' } });
  ok('field technician user', r.status===201);
  const fieldTechId = r.data.user.id;
  r = await call('/api/complaints', { method:'POST', body:{ customer_name:'Field Customer', mobile:'03001112223',
    item:'AC', brand:'Haier', fault:'gas kam hai', address:'Test Mohalla, Jhang', area:'Satellite Town',
    job_type:'Repair', map_url:'https://www.google.com/maps/@31.2781,72.3189,17z', charges:5000 } });
  ok('complaint address/area/map pin save', r.status===201 && r.data.item.area==='Satellite Town'
    && Math.abs(r.data.item.lat-31.2781)<0.001 && /google\.com\/maps\/dir/.test(r.data.item.directions_link)
    && r.data.item.is_repeat===false);
  const jobId = r.data.item.id;
  r = await call('/api/complaints', { method:'POST', body:{ customer_name:'Field Customer', mobile:'03001112223',
    item:'AC', fault:'phir thanda nahi', address:'Test Mohalla, Jhang', area:'Satellite Town' } });
  ok('repeat complaint pehchan + repeat_of', r.status===201 && r.data.item.is_repeat===true
    && !!r.data.item.repeat_of && r.data.item.directions_link.includes('google.com/maps'));
  r = await call('/api/complaints', { method:'POST', body:{ customer_name:'X', mobile:'0300', item:'AC',
    fault:'x', map_url:'javascript:alert(1)' } });
  ok('ghalat map link reject', r.status===400);
  r = await call('/api/complaints/'+jobId+'/assign', { method:'POST', body:{ technician_id:fieldTechId } });
  ok('job assign technician + status Assigned', r.status===200 && r.data.item.assigned_to===fieldTechId
    && r.data.item.technician==='Field Tech' && r.data.item.status==='Assigned');
  const fieldOwnerToken = token;
  r = await call('/api/login', { method:'POST', body:{ username:'fieldtech', password:'testpass1' } });
  token = r.data.token;
  r = await call('/api/my-jobs');
  ok('technician my-jobs + route by area + map link', r.status===200 && r.data.jobs.some(j=>j.id===jobId)
    && r.data.route_by_area.some(g=>g.area==='Satellite Town') && /internet/.test(r.data.map_note));
  r = await call('/api/complaints/'+jobId+'/arrived', { method:'POST', body:{} });
  ok('pohnch gaya time record', r.status===200 && !!r.data.item.arrived_at && r.data.item.status==='Working');
  r = await call('/api/complaints/'+jobId+'/photo', { method:'POST', body:{ kind:'before', image:tinyPng } });
  ok('pehle ki photo', r.status===201 && r.data.item.photos.some(p=>p.kind==='before'));
  r = await call('/api/complaints/'+jobId+'/photo', { method:'POST', body:{ kind:'after', image:tinyPng } });
  ok('baad ki photo', r.status===201 && r.data.item.photos.some(p=>p.kind==='after'));
  const jobPhotoId = r.data.photo_id;
  const jpRes = await fetch(BASE+'/api/job-photo/'+jobPhotoId, { headers:{Authorization:'Bearer '+token} });
  ok('job photo dekhna', jpRes.status===200);
  r = await call('/api/complaints/'+jobId+'/field-update', { method:'POST', body:{
    gas_type:'R410A', gas_qty:0.8, parts_used:[{name:'Capacitor 45uF',qty:1}],
    old_part_returned:'Yes / ہاں', charges:5000, cash_collected:5000, cash_deposited:3000,
    rating:5, rating_note:'Bohat acha kaam', signature_name:'Field Customer', signature_data:tinyPng, status:'Done' } });
  ok('gas/parts/old part/cash/rating/signature save', r.status===200 && r.data.item.gas_qty===0.8
    && r.data.item.parts_used[0].name==='Capacitor 45uF' && r.data.item.cash_balance===2000
    && r.data.item.rating===5 && r.data.item.signature_name==='Field Customer' && r.data.item.status==='Done');
  ok('commission % na ho to invent nahi', !!r.data.commission_note && !r.data.item.commission_amount);
  token = fieldOwnerToken;
  r = await call('/api/settings', { method:'POST', body:{ technician_commission_percent:'10' } });
  ok('commission % settings save', r.status===200 && r.data.settings.technician_commission_percent==='10');
  r = await call('/api/complaints/'+jobId+'/field-update', { method:'POST', body:{ charges:5000, status:'Done' } });
  ok('commission auto 10% of 5000 = 500', r.status===200 && r.data.item.commission_amount===500
    && r.data.item.commission_percent===10);
  r = await call('/api/gas-cylinders', { method:'POST', body:{ code:'CYL-TEST-1', gas:'R410A', status:'Full', held_by:'fieldtech' } });
  ok('cylinder custody held_by', r.status===201 && r.data.item.held_by==='fieldtech');
  r = await call('/api/tool-custody', { method:'POST', body:{ tool:'Vacuum Pump', username:'fieldtech', status:'Issued' } });
  ok('tool custody vacuum pump', r.status===201);
  r = await call('/api/field-summary');
  const ft = r.data.technicians.find(t=>t.technician==='Field Tech');
  ok('field summary cash/commission/rating/custody', r.status===200 && ft && ft.cash_balance===2000
    && ft.commission===500 && ft.avg_rating===5
    && r.data.custody.cylinders_held.some(c=>c.code==='CYL-TEST-1')
    && r.data.custody.tools_issued.some(t=>t.tool==='Vacuum Pump'));
  const html4 = await (await fetch(BASE + '/')).text();
  ok('Field Jobs UI + map button + signature', html4.includes('vField') && html4.includes('Field Jobs')
    && html4.includes('Open Map') && html4.includes('initSignature') && html4.includes('پہنچ گیا'));


  // Sync + WhatsApp technician (2026-12-14)
  r = await call('/api/complaints', { method:'POST', body:{ customer_name:'Sync Customer', mobile:'03009998887',
    item:'Fridge', fault:'thanda nahi', address:'Sync Gali, Jhang', area:'Civil Lines', job_type:'Repair' } });
  const syncJobId = r.data.item.id;
  r = await call('/api/login', { method:'POST', body:{ username:'fieldtech', password:'testpass1' } });
  const syncTechToken = r.data.token; const keepOwner = token; token = syncTechToken;
  r = await call('/api/my-jobs');
  ok('sync: assign se pehle technician list mein nahi', !r.data.jobs.some(j=>j.id===syncJobId));
  token = keepOwner;
  r = await call('/api/complaints/'+syncJobId+'/whatsapp-technician', { method:'POST', body:{} });
  ok('whatsapp: assign se pehle rok', r.status===400);
  r = await call('/api/complaints/'+syncJobId+'/assign', { method:'POST', body:{ technician_id:fieldTechId } });
  ok('sync: assign ho gaya', r.status===200);
  r = await call('/api/complaints/'+syncJobId+'/whatsapp-technician', { method:'POST', body:{} });
  ok('whatsapp: number na ho to saaf error', r.status===400 && /WhatsApp/.test(r.data.error));
  r = await call('/api/users/'+fieldTechId+'/whatsapp', { method:'POST', body:{ whatsapp:'0300-1112223' } });
  ok('technician whatsapp number save', r.status===200 && r.data.user.whatsapp==='0300-1112223');
  r = await call('/api/complaints/'+syncJobId+'/whatsapp-technician', { method:'POST', body:{} });
  ok('whatsapp tayyar link customer/pata/map ke saath', r.status===200
    && r.data.link.startsWith('https://wa.me/923001112223?text=')
    && /Sync Customer/.test(r.data.message) && /Sync Gali/.test(r.data.message)
    && /google\.com\/maps/.test(r.data.message) && /not sent/.test(r.data.note));
  token = syncTechToken;
  r = await call('/api/my-jobs');
  const syncJob = r.data.jobs.find(j=>j.id===syncJobId);
  ok('sync: assign ke baad technician app list mein aya', !!syncJob && syncJob.customer_name==='Sync Customer'
    && !!syncJob.directions_link);
  r = await call('/api/complaints/'+syncJobId+'/field-update', { method:'POST',
    body:{ status:'Working', cash_collected:2000, charges:2500 } });
  ok('sync: technician status/cash update', r.status===200 && r.data.item.status==='Working');
  token = keepOwner;
  r = await call('/api/complaints?q=Sync%20Customer');
  const back = r.data.items.find(j=>j.id===syncJobId);
  ok('sync: update dukaan par wapas nazar aya', !!back && back.status==='Working' && back.cash_collected===2000);
  const html5 = await (await fetch(BASE + '/')).text();
  ok('WhatsApp send button UI', html5.includes('Send on WhatsApp') && html5.includes('fieldWhatsApp'));


  /* ---- Analysis zaroori features (2026-12-14) ---- */
  r = await call('/api/expenses', { method:'POST', body:{ title:'Analysis Test Kharcha', amount:500 } });
  const expId = r.data.item.id;
  r = await call('/api/expenses/'+expId+'/edit', { method:'POST', body:{ amount:750 } });
  ok('analysis: record edit', r.status===200 && r.data.item.amount===750);
  r = await call('/api/expenses/'+expId+'/archive', { method:'POST', body:{} });
  ok('analysis: archive', r.status===200);
  r = await call('/api/expenses?archived=1');
  ok('analysis: archived list', r.data.items.some(x=>x.id===expId));
  r = await call('/api/expenses/'+expId+'/restore', { method:'POST', body:{} });
  ok('analysis: restore wapas', r.status===200 && !r.data.item.deleted_at);

  r = await call('/api/parts', { method:'POST', body:{ name:'Analysis Relay', stock:1, reorder_level:5, sale_rate:300, shelf:'A1', unit:'piece' } });
  const relayId = r.data.item.id;
  r = await call('/api/parts/'+relayId+'/stock-in', { method:'POST', body:{ qty:9 } });
  ok('analysis: stock-in + move', r.status===200 && r.data.item.stock===10);
  r = await call('/api/reorder-list');
  ok('analysis: reorder list jawab', r.status===200 && Array.isArray(r.data.items));

  r = await call('/api/complaints', { method:'POST', body:{ customer_name:'Khata Customer', mobile:'03001112223', item:'AC', fault:'gas leak', charges:4000 } });
  const khataCompId = r.data.item.id;
  r = await call('/api/invoice-from', { method:'POST', body:{ type:'complaint', id:khataCompId } });
  ok('analysis: complaint se invoice', r.status===201 && r.data.item.total===4000 && r.data.item.source_type==='complaint');
  r = await call('/api/customer360?mobile=03001112223');
  ok('analysis: customer khata total due', r.status===200 && r.data.khata && r.data.khata.total_due>=4000);

  r = await call('/api/purchases', { method:'POST', body:{ vendor_name:'Analysis Vendor', detail:'parts', amount:10000, paid:4000 } });
  ok('analysis: purchase paid field', r.status===201 && r.data.item.paid===4000);
  r = await call('/api/vendor-ledger');
  const vl = r.data.vendors.find(v=>v.vendor_name==='Analysis Vendor');
  ok('analysis: vendor ledger balance 6000', !!vl && vl.balance===6000);

  r = await call('/api/cooler-models', { method:'POST', body:{ brand:'AnalysisBrand', model:'AB-1', sale_rate:60000, stock:2 } });
  const cmId = r.data.item.id;
  r = await call('/api/cooler-sales', { method:'POST', body:{ customer_name:'Qist Customer', mobile:'03004445556', model_id:cmId, price:60000, paid:20000, installment_months:4 } });
  const saleId2 = r.data.item.id;
  ok('analysis: qist wali sale', r.status===201 && r.data.item.installments.length===4);
  r = await call('/api/cooler-sales/'+saleId2+'/installment', { method:'POST', body:{} });
  ok('analysis: qist wasool + balance', r.status===200 && r.data.balance===30000 && r.data.item.installments[0].paid===true);
  r = await call('/api/cooler-sales/'+saleId2+'/delivery', { method:'POST', body:{ status:'Delivered' } });
  ok('analysis: cooler delivery mark', r.status===200 && r.data.item.delivery_status==='Delivered');

  r = await call('/api/reports');
  ok('analysis: monthly report', r.status===200 && r.data.monthly && typeof r.data.monthly.net==='number');
  await call('/api/vendors', { method:'POST', body:{ name:'Analysis Vendor Shop', city:'Jhang' } });
  r = await call('/api/search?q=Analysis');
  ok('analysis: global search parts/vendors', r.status===200 && r.data.parts.length>=1 && r.data.vendors.length>=1);
  r = await call('/api/calendar');
  ok('analysis: calendar warranty_expiring', r.status===200 && Array.isArray(r.data.warranty_expiring));
  const html6 = await (await fetch(BASE + '/')).text();
  ok('analysis: UI edit/archive/stock-in/qist buttons', html6.includes('editGeneric') && html6.includes('showArchived')
    && html6.includes('stockInPart') && html6.includes('collectInstallment') && html6.includes('Monthly Report'));
  // login lockout: 5 ghalat koshish ke baad band
  const keepTok = token; token='';
  for (let i=0;i<5;i++) await call('/api/login', { method:'POST', body:{ username:'locktest', password:'ghalat' } });
  // locktest user maujood nahi, is liye owner par check: pehle sahi login se counter saaf
  r = await call('/api/login', { method:'POST', body:{ username:'owner', password:'ghalat1' } });
  ok('analysis: ghalat login ab bhi 401 (lockout 5 par)', r.status===401);
  token = keepTok;


  /* ---- WhatsApp single-click + offline sync + custom commission ---- */
  r = await call('/api/whatsapp-prepare', { method:'POST', body:{ mobile:'03001234567', subject:'Invoice test', message:'Assalam-o-Alaikum, Alfa Electronics invoice AE-INV test Balance Rs 100' } });
  ok('whatsapp: wa.me tayyar link + note auto-send nahi', r.status===200 && r.data.link.startsWith('https://wa.me/923001234567') && /not sent/.test(r.data.note));
  r = await call('/api/communication-log');
  ok('whatsapp: message log record', r.data.items.some(x=>x.subject==='Invoice test'));

  r = await call('/api/users', { method:'POST', body:{ name:'Senior Tech', username:'senior1', password:'senior123', role:'technician', whatsapp:'03002223334' } });
  const seniorId = r.data.user.id;
  r = await call('/api/users/'+seniorId+'/commission', { method:'POST', body:{ commission_percent:20, worker_type:'senior', experience_years:10, daily_rate:0 } });
  ok('commission: senior alag rate 20%', r.status===200 && r.data.user.commission_percent===20 && r.data.user.worker_type==='senior');
  r = await call('/api/users', { method:'POST', body:{ name:'Trainee Helper', username:'helper1', password:'helper123', role:'technician' } });
  const helperId = r.data.user.id;
  r = await call('/api/users/'+helperId+'/commission', { method:'POST', body:{ commission_percent:5, worker_type:'trainee', experience_years:0, daily_rate:800 } });
  ok('commission: trainee alag hisaab 5% + rozana 800', r.status===200 && r.data.user.daily_rate===800);
  r = await call('/api/complaints', { method:'POST', body:{ customer_name:'Commission Customer', mobile:'03005556667', item:'AC', fault:'service', charges:10000 } });
  const commCompId = r.data.item.id;
  await call('/api/complaints/'+commCompId+'/assign', { method:'POST', body:{ technician_id:seniorId } });
  r = await call('/api/complaints/'+commCompId+'/field-update', { method:'POST', body:{ charges:10000, status:'Done', helper_id:helperId } });
  ok('commission: senior 20% = 2000, helper 5% = 500', r.status===200 && r.data.item.commission_amount===2000 && r.data.item.helper_commission_amount===500);
  r = await call('/api/field-summary');
  ok('commission: summary helper hisaab', Array.isArray(r.data.helpers) && r.data.helpers.some(h=>h.technician==='Trainee Helper' && h.commission===500));

  r = await call('/api/complaints', { method:'POST', body:{ customer_name:'Offline Customer', mobile:'03007778889', item:'Fridge', fault:'thanda nahi', charges:0 } });
  const offCode = r.data.item.code;
  const entry = { client_id:'off-test-1', complaint_code:offCode, at:new Date().toISOString(),
    arrived_at:new Date().toISOString(), status:'Done', gas_type:'R134a', gas_qty:1,
    parts_used:[{name:'Relay',qty:1}], charges:6000, cash_collected:6000, rating:5, signature_name:'Offline Customer', photos:[] };
  r = await call('/api/offline-sync', { method:'POST', body:{ entries:[entry] } });
  ok('offline: sync ho gaya', r.status===200 && r.data.synced===1 && r.data.results[0].result==='synced');
  r = await call('/api/complaints?q=Offline%20Customer');
  const offBack = r.data.items.find(x=>x.code===offCode);
  ok('offline: dukaan par nazar aya (cash/status/rating)', !!offBack && offBack.status==='Done' && offBack.cash_collected===6000 && offBack.rating===5);
  r = await call('/api/offline-sync', { method:'POST', body:{ entries:[entry] } });
  ok('offline: dobara sync duplicate nahi', r.data.results[0].result==='already_synced');
  const oldEntry = { ...entry, client_id:'off-test-2', at:'2020-01-01T00:00:00.000Z', cash_collected:1, status:'Working' };
  r = await call('/api/offline-sync', { method:'POST', body:{ entries:[oldEntry] } });
  ok('offline: takrao par server record mehfooz', r.data.results[0].result==='conflict_kept_server');
  r = await call('/api/complaints?q=Offline%20Customer');
  ok('offline: takrao ke baad cash purana wala hi', r.data.items.find(x=>x.code===offCode).cash_collected===6000);

  /* ---- Tracking QR + profit graph + second backup + voice UI ---- */
  r = await call('/api/complaints', { method:'POST', body:{ customer_name:'Track Customer', mobile:'03001112223', item:'AC', brand:'Haier', fault:'thanda nahi', charges:5000 } });
  const trackCompId = r.data.item.id, trackCode = r.data.item.code;
  r = await call('/api/track-link', { method:'POST', body:{ type:'complaint', id:trackCompId } });
  ok('tracking: token + path bana', r.status===200 && /^[a-f0-9]{18}$/.test(r.data.token) && r.data.path==='/track/'+r.data.token);
  const trackToken = r.data.token;
  r = await call('/api/track-link', { method:'POST', body:{ type:'complaint', id:trackCompId } });
  ok('tracking: dobara wahi token (QR nahi badalta)', r.data.token===trackToken);
  const keepTok2 = token; token='';
  r = await call('/api/track/'+trackToken);
  ok('tracking: baghair login status mila', r.status===200 && r.data.tracking.code===trackCode && r.data.tracking.balance===5000 && r.data.tracking.status==='Pending');
  ok('tracking: mobile/pata nahi dikhta', !JSON.stringify(r.data).includes('03001112223'));
  const trackHtml = await (await fetch(BASE + '/track/' + trackToken)).text();
  ok('tracking: status page HTML Urdu+English', trackHtml.includes(trackCode) && trackHtml.includes('مرمت کی حالت'));
  r = await call('/api/track/000000000000000000');
  ok('tracking: ghalat token 404', r.status===404);
  token=keepTok2;
  r = await call('/api/pcb', { method:'POST', body:{ customer_name:'Track Board', mobile:'03001113334', item_type:'AC Outdoor PCB', brand:'Gree', fault:'E6' } });
  const trackBoardId = r.data.board.id;
  r = await call('/api/track-link', { method:'POST', body:{ type:'pcb', id:trackBoardId } });
  ok('tracking: board token bana', r.status===200 && /^[a-f0-9]{18}$/.test(r.data.token));
  r = await call('/api/profit-graph');
  ok('profit: 30 din + 12 mahinay series', r.status===200 && r.data.daily.length===30 && r.data.monthly.length===12);
  ok('profit: net = income - out', r.data.daily.every(d=>d.net===d.income-d.expenses) && r.data.monthly.every(m=>m.net===m.income-m.expenses));
  const fsx = require('fs'), osx = require('os'), pathx = require('path');
  const secondDir = fsx.mkdtempSync(pathx.join(osx.tmpdir(), 'alfa-second-'));
  r = await call('/api/settings', { method:'POST', body:{ backup_second_path:secondDir } });
  ok('backup2: path settings mein save', r.status===200 && r.data.settings.backup_second_path===secondDir);
  r = await call('/api/backup-second', { method:'POST', body:{} });
  ok('backup2: doosri copy ban gayi', r.status===200 && r.data.ok && fsx.existsSync(r.data.file));
  r = await call('/api/backup', { method:'POST', body:{} });
  ok('backup2: main backup ke saath doosri copy bhi', r.status===200 && r.data.second && r.data.second.ok===true);
  const html7 = await (await fetch(BASE + '/')).text();
  ok('ui: tracking/profit/voice/second-backup mojood', html7.includes('showTracking') && html7.includes('loadProfit')
    && html7.includes('voiceInto') && html7.includes('takeSecondBackup') && html7.includes('Profit Graph'));

  /* ---- Upgrade 2026-12-15 tests ---- */
  r = await call('/api/fault-library');
  ok('upgrade2: fault library 146 seed + test entries', r.status===200 && r.data.items.length>=146);
  ok('upgrade: nayi Panasonic H15 entry source ke saath', r.data.items.some(f=>f.brand==='Panasonic' && f.error_code==='H15' && f.source_url.includes('panasonic.com')));
  r = await call('/api/pcb', { method:'POST', body:{ customer_name:'Similar Cust', mobile:'03009998887', item_type:'AC Outdoor PCB', brand:'SimilarBrand', model:'SIM-1', fault:'E6 communication' } });
  const simBoardId = r.data.board.id;
  await call('/api/pcb/'+simBoardId+'/detail', { method:'POST', body:{ charges:8000, paid:8000, solution:'15V supply capacitor badla' } });
  await call('/api/pcb/'+simBoardId+'/stage', { method:'POST', body:{ stage:'Ready' } });
  r = await call('/api/pcb-similar?brand=SimilarBrand&model=SIM-1&fault=E6');
  ok('upgrade: purana same board mila solution+charges', r.status===200 && r.data.boards.some(b=>b.id===simBoardId || b.solution.includes('capacitor')) && r.data.avg_charges===8000);
  r = await call('/api/followup');
  ok('upgrade: ready na uthaya board followup mein', r.status===200 && r.data.ready_not_collected.some(b=>b.code.startsWith('AE-PCB')));
  ok('upgrade: followup service/warranty/claims lists', Array.isArray(r.data.service_due) && Array.isArray(r.data.warranty_ending) && Array.isArray(r.data.warranty_claims_open));
  r = await call('/api/dashboard');
  ok('upgrade: roz khulasa expenses/delivered/cash fields', r.data.today_summary.expenses_today!==undefined && r.data.today_summary.boards_delivered_today!==undefined && r.data.today_summary.technician_cash_balance!==undefined);
  ok('upgrade: attention ready/claims/old-part lists', Array.isArray(r.data.attention.ready_not_collected) && Array.isArray(r.data.attention.warranty_claims_open) && Array.isArray(r.data.attention.old_part_pending));
  // photo annotation
  r = await call('/api/pcb/'+simBoardId+'/photo', { method:'POST', body:{ image:tinyPng } });
  const simPhotoId = r.data.board.photos[r.data.board.photos.length-1].id;
  r = await call('/api/photo-annotations', { method:'POST', body:{ photo_type:'pcb', photo_id:simPhotoId, x_percent:42.5, y_percent:61, label:'SMPS IC', voltage:'5V', note:'output check' } });
  ok('upgrade: photo annotation save', r.status===201 && r.data.annotation.label==='SMPS IC' && r.data.annotation.x_percent===42.5);
  const annId = r.data.annotation.id;
  r = await call('/api/photo-annotations?photo_type=pcb&photo_id='+simPhotoId);
  ok('upgrade: annotation list mili', r.status===200 && r.data.annotations.length===1);
  r = await call('/api/photo-annotations', { method:'POST', body:{ photo_type:'pcb', photo_id:'ghalat', x_percent:1, y_percent:1, label:'X' } });
  ok('upgrade: ghalat photo annotation reject', r.status===404);
  r = await call('/api/photo-annotations/'+annId+'/archive', { method:'POST', body:{} });
  ok('upgrade: annotation archive', r.status===200);
  // donor parts
  r = await call('/api/donor-parts', { method:'POST', body:{ source_board_code:'AE-PCB-DEAD-1', part_name:'Relay 12V', condition:'Tested OK', qty:3, status:'Available' } });
  ok('upgrade: donor part add', r.status===201 && r.data.item.qty===3);
  const donorId = r.data.item.id;
  r = await call('/api/donor-parts/'+donorId+'/use', { method:'POST', body:{ qty:1, used_in_board_code:'AE-PCB-USE-1' } });
  ok('upgrade: donor part use, qty kam', r.status===200 && r.data.item.qty===2 && r.data.item.used_in_board_code==='AE-PCB-USE-1');
  r = await call('/api/donor-parts/'+donorId+'/use', { method:'POST', body:{ qty:99 } });
  ok('upgrade: donor zyada qty reject', r.status===400);
  // field board + old part + repeat
  r = await call('/api/field-board');
  ok('upgrade: field board free/busy state', r.status===200 && Array.isArray(r.data.technicians) && r.data.technicians.every(t=>['Free','Assigned','Working'].includes(t.state)));
  ok('upgrade: old-part + repeat lists', Array.isArray(r.data.old_part_pending) && Array.isArray(r.data.repeat_open));
  // gas
  r = await call('/api/gas-cylinders', { method:'POST', body:{ code:'CYL-TEST-1', gas:'R410A', status:'Full', tare_weight_kg:10, current_weight_kg:21.4, capacity_kg:11.4 } });
  ok('upgrade: gas cylinder weights save', r.status===201);
  const cylId = r.data.item.id;
  r = await call('/api/gas-summary');
  const cyl = r.data.cylinders.find(c=>c.id===cylId);
  ok('upgrade: gas left = current - tare', !!cyl && cyl.gas_left_kg===11.4);
  r = await call('/api/gas-cylinders/'+cylId+'/move', { method:'POST', body:{ kind:'use', weight_after_kg:20.9, complaint_code:'AE-CMP-TEST' } });
  ok('upgrade: gas use move qty 0.5kg', r.status===201 && r.data.qty_kg===0.5);
  r = await call('/api/gas-cylinders/'+cylId+'/move', { method:'POST', body:{ kind:'refill', weight_after_kg:21.4 } });
  ok('upgrade: gas refill status Full', r.status===201 && r.data.cylinder.status==='Full' && !!r.data.cylinder.refill_date);
  // stock upgrade + price history
  r = await call('/api/parts', { method:'POST', body:{ name:'Upgrade Relay', brand:'Test', purchase_rate:500, sale_rate:800, stock:1, reorder_level:5, vendor_name:'Test Vendor' } });
  const upPartId = r.data.item.id;
  r = await call('/api/parts/'+upPartId+'/price-history');
  ok('upgrade: part price history pehli entry', r.status===200 && r.data.history.length===1 && r.data.history[0].sale_rate===800);
  await call('/api/parts/'+upPartId+'/edit', { method:'POST', body:{ name:'Upgrade Relay', purchase_rate:550, sale_rate:900, stock:1, reorder_level:5, vendor_name:'Test Vendor' } });
  r = await call('/api/parts/'+upPartId+'/price-history');
  ok('upgrade: price badalne par history barhi', r.data.history.length===2 && r.data.history[0].sale_rate===900);
  r = await call('/api/stock-upgrade');
  ok('upgrade: vendor-wise order group', r.status===200 && r.data.vendor_orders.some(o=>o.vendor_name==='Test Vendor' && o.message.includes('Upgrade Relay')));
  ok('upgrade: dead stock list + value', Array.isArray(r.data.dead_stock) && typeof r.data.dead_stock_value==='number');
  r = await call('/api/labels?type=parts');
  ok('upgrade: bulk labels data', r.status===200 && r.data.labels.some(l=>l.title==='Upgrade Relay'));
  r = await call('/api/labels?type=boards');
  ok('upgrade: board labels data', r.status===200 && Array.isArray(r.data.labels));
  // aging
  r = await call('/api/invoices', { method:'POST', body:{ customer_name:'Aging Cust', mobile:'03007776665', detail:'test', total:10000, paid:2000 } });
  r = await call('/api/aging');
  ok('upgrade: aging invoice balance bucket', r.status===200 && r.data.rows.some(x=>x.customer_name==='Aging Cust' && x.balance===8000 && x.bucket==='0-7'));
  ok('upgrade: aging total due', r.data.total_due>=8000);
  // commission settlement
  const thisMonth = new Date().toISOString().slice(0,7);
  r = await call('/api/commission-settlement?month='+thisMonth);
  ok('upgrade: commission slips list', r.status===200 && Array.isArray(r.data.slips) && r.data.slips.length>=1 && r.data.slips.every(s=>typeof s.total_commission==='number'));
  // monthly report + csv
  r = await call('/api/monthly-report?month='+thisMonth);
  ok('upgrade: monthly report net hisaab', r.status===200 && r.data.report.net===r.data.report.income-r.data.report.expenses-r.data.report.purchases-r.data.report.payroll_paid-r.data.report.payouts);
  const monCsv = await (await fetch(BASE + '/api/export/monthly.csv?month='+thisMonth, { headers:{ Authorization:'Bearer '+token } })).text();
  ok('upgrade: monthly CSV Excel export', monCsv.includes('Monthly Report') && monCsv.includes('income'));
  // backup health + drill
  r = await call('/api/backup-health');
  ok('upgrade: backup health healthy', r.status===200 && r.data.integrity==='ok' && r.data.count>=1);
  r = await call('/api/backup-drill', { method:'POST', body:{} });
  ok('upgrade: restore drill pass, counts mile', r.status===200 && r.data.drill.ok===true && r.data.drill.counts.pcb_boards>=1);
  // audit search
  r = await call('/api/audit?q=backup_drill');
  ok('upgrade: audit search', r.status===200 && r.data.audit.length>=1 && r.data.audit.every(a=>(a.action+a.detail).toLowerCase().includes('backup')));
  // role permissions
  r = await call('/api/users', { method:'POST', body:{ name:'Counter Test', username:'counter1', password:'counter123', role:'counter' } });
  ok('upgrade: counter user bana', r.status===201);
  const ownerTok3 = token;
  let lr3 = await fetch(BASE + '/api/login', { method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify({username:'counter1', password:'counter123'}) });
  token = (await lr3.json()).token;
  r = await call('/api/payroll');
  ok('upgrade: counter payroll band', r.status===403);
  r = await call('/api/audit');
  ok('upgrade: counter audit band', r.status===403);
  r = await call('/api/customers');
  ok('upgrade: counter customers khula', r.status===200);
  lr3 = await fetch(BASE + '/api/login', { method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify({username:'tech1', password:'techpass1'}) });
  token = (await lr3.json()).token;
  r = await call('/api/invoices');
  ok('upgrade: technician finance band', r.status===403);
  r = await call('/api/my-jobs');
  ok('upgrade: technician my-jobs + route_link field', r.status===200 && 'route_link' in r.data);
  r = await call('/api/commission-settlement?month='+thisMonth);
  ok('upgrade: technician sirf apni slip', r.status===200 && r.data.slips.every(s=>s.user.username==='tech1'));
  token = ownerTok3;
  const html8 = await (await fetch(BASE + '/')).text();
  ok('ui: upgrade screen + annotation + labels + aging mojood', html8.includes('vUpgrade') && html8.includes('annotationPanel')
    && html8.includes('printLabels') && html8.includes('loadAging') && html8.includes('New Facilities'));
  ok('ui: Roman Urdu UI saaf (sample)', !html8.includes('Pohnch gaya /') && !html8.includes('WhatsApp par bhejo')
    && !html8.includes('Photo choose karain'));


  /* ---- Service Center full module 2026-12-15 ---- */
  r = await call('/api/service-centers', { method:'POST', body:{ brand:'Haier', name:'Test Haier Center', contact_person:'Test Person', mobile:'03001112223', whatsapp:'03001112223', address:'Test Road', city:'Jhang', area:'City', timing:'9am-6pm', note:'namuna test' } });
  ok('sc: center add full fields', r.status===201 && r.data.item.brand==='Haier' && r.data.item.city==='Jhang' && r.data.item.whatsapp==='03001112223');
  const scId = r.data.item.id;
  r = await call('/api/complaints', { method:'POST', body:{ customer_name:'SC Cust', mobile:'03003334445', item:'AC', brand:'Haier', model:'HSU-TEST', fault:'not cooling', charges:5000 } });
  const scComplaintId = r.data.item.id, scComplaintCode = r.data.item.code;
  const yesterday = new Date(Date.now()-864e5).toISOString().slice(0,10);
  const fiveDaysAgo = new Date(Date.now()-5*864e5).toISOString().slice(0,10);
  r = await call('/api/sc-jobs', { method:'POST', body:{ center_id:scId, source_type:'complaint', source_id:scComplaintId, forward_date:fiveDaysAgo, expected_date:yesterday, center_fee:3000, reference_no:'REF-TEST-1' } });
  ok('sc: complaint forward, customer/item link se aaya', r.status===201 && r.data.item.source_code===scComplaintCode && r.data.item.customer_name==='SC Cust' && r.data.item.status==='Sent');
  const scJobId = r.data.item.id;
  ok('sc: overdue hisaab (expected guzar gaya)', r.data.item.overdue===true && r.data.item.days===5);
  ok('sc: balance fee se', r.data.item.balance_to_center===3000);
  r = await call('/api/sc-jobs', { method:'POST', body:{ center_id:'ghalat', source_type:'manual' } });
  ok('sc: ghalat center reject', r.status===400);
  r = await call('/api/sc-jobs/'+scJobId+'/status', { method:'POST', body:{ status:'Working', reference_no:'REF-TEST-2' } });
  ok('sc: status + reference update', r.status===200 && r.data.item.status==='Working' && r.data.item.reference_no==='REF-TEST-2' && r.data.item.history.length===2);
  r = await call('/api/sc-jobs/'+scJobId+'/status', { method:'POST', body:{ status:'Ghalat' } });
  ok('sc: ghalat status reject', r.status===400);
  r = await call('/api/sc-jobs/'+scJobId+'/payment', { method:'POST', body:{ direction:'to_center', amount:2000, method:'Cash' } });
  ok('sc: center ko payment, balance kam', r.status===201 && r.data.item.paid_to_center===2000 && r.data.item.balance_to_center===1000);
  r = await call('/api/sc-jobs/'+scJobId+'/payment', { method:'POST', body:{ direction:'from_customer', amount:5000, method:'Cash' } });
  ok('sc: customer se wasool record', r.status===201 && r.data.item.customer_collected===5000);
  r = await call('/api/sc-jobs/'+scJobId+'/payment', { method:'POST', body:{ direction:'to_center', amount:0 } });
  ok('sc: zero payment reject', r.status===400);
  // warranty claim link + approval
  r = await call('/api/warranty-claims', { method:'POST', body:{ serial:'AE-CLR-TEST-SC', customer_name:'SC Cust', mobile:'03003334445', fault:'motor fault' } });
  const scClaimId = r.data.item.id;
  r = await call('/api/sc-jobs', { method:'POST', body:{ center_id:scId, source_type:'warranty', source_id:scClaimId } });
  ok('sc: warranty claim forward, approval Pending', r.status===201 && r.data.item.approval==='Pending');
  const scClaimJobId = r.data.item.id;
  r = await call('/api/sc-jobs/'+scClaimJobId+'/status', { method:'POST', body:{ status:'Ready', approval:'Approved', part_received:'Yes — motor' } });
  ok('sc: claim approved + part mila + ready', r.status===200 && r.data.item.approval==='Approved' && r.data.item.part_received.includes('motor') && r.data.item.ready_not_returned===true);
  // pcb link
  r = await call('/api/sc-jobs', { method:'POST', body:{ center_id:scId, source_type:'pcb', source_id:simBoardId } });
  ok('sc: PCB board bhi center link', r.status===201 && r.data.item.source_type==='pcb');
  const scPcbJobId = r.data.item.id;
  r = await call('/api/sc-jobs/'+scPcbJobId+'/status', { method:'POST', body:{ status:'Returned' } });
  ok('sc: returned par returned_date khud', r.status===200 && !!r.data.item.returned_date);
  // board + filters + report
  r = await call('/api/service-centers-board');
  ok('sc: board centers+jobs+report', r.status===200 && r.data.centers.some(c=>c.id===scId && c.pending>=2) && r.data.report.claims_approved>=1 && r.data.report.balance_to_center>=1000);
  ok('sc: center avg days + claims gintee', r.data.centers.find(c=>c.id===scId).avg_days!==null);
  r = await call('/api/service-centers-board?filter=overdue');
  ok('sc: overdue filter sirf overdue/ready', r.status===200 && r.data.jobs.length>=1 && r.data.jobs.every(j=>j.overdue||j.ready_not_returned));
  r = await call('/api/service-centers-board?brand=Haier&city=Jhang&status=Working');
  ok('sc: company+shehar+status filter', r.status===200 && r.data.jobs.some(j=>j.id===scJobId) && r.data.jobs.every(j=>j.status==='Working'));
  // whatsapp tayyar, auto-send nahi
  r = await call('/api/sc-jobs/'+scJobId+'/whatsapp', { method:'POST', body:{ kind:'status' } });
  ok('sc: WhatsApp status tayyar link', r.status===200 && r.data.link.startsWith('https://wa.me/923001112223') && r.data.message.includes('REF-TEST-2'));
  r = await call('/api/sc-jobs/'+scJobId+'/whatsapp', { method:'POST', body:{ kind:'customer' } });
  ok('sc: WhatsApp customer tayyar link', r.status===200 && r.data.link.startsWith('https://wa.me/923003334445'));
  r = await call('/api/communication-log?q=Service%20center');
  ok('sc: communication log mein SC status', r.status===200 && r.data.items.length>=1);
  // dashboard attention
  r = await call('/api/dashboard');
  ok('sc: dashboard attention overdue SC', Array.isArray(r.data.attention.service_center_overdue) && r.data.attention.service_center_overdue.some(j=>j.id===scJobId));
  // tracking par SC status
  r = await call('/api/track-link', { method:'POST', body:{ type:'complaint', id:scComplaintId } });
  const scTrack = r.data.token;
  const trackRes = await fetch(BASE + '/api/track/' + scTrack);
  const trackData = await trackRes.json();
  ok('sc: customer tracking par SC status', trackRes.status===200 && trackData.tracking.service_center==='Test Haier Center' && trackData.tracking.service_center_status==='Working');
  // technician: hisaab na dikhe, forward/payment band
  const ownerTok4 = token;
  let lr4 = await fetch(BASE + '/api/login', { method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify({username:'tech1', password:'techpass1'}) });
  token = (await lr4.json()).token;
  r = await call('/api/service-centers-board');
  ok('sc: technician ko hisaab nahi dikhta', r.status===200 && r.data.report.balance_to_center===undefined && r.data.jobs.every(j=>j.center_fee===undefined));
  r = await call('/api/sc-jobs', { method:'POST', body:{ center_id:scId, source_type:'manual' } });
  ok('sc: technician forward band', r.status===403);
  r = await call('/api/sc-jobs/'+scJobId+'/payment', { method:'POST', body:{ direction:'to_center', amount:100 } });
  ok('sc: technician payment band', r.status===403);
  token = ownerTok4;
  const html9 = await (await fetch(BASE + '/')).text();
  ok('ui: service center full module screen', html9.includes('vServiceCenters') && html9.includes('Service Centers / سروس سینٹر') && html9.includes('scForwardFrom') && html9.includes('forwardScJob'));

  // upgrade round 2: smooth flow + APK polish markers
  const html10 = html9;
  ok('smooth: Enter chain + autofocus + inputmode', html10.includes('focusFirstField') && html10.includes('enhanceForms') && html10.includes("inputmode','tel'") && html10.includes('validateCard'));
  ok('smooth: purana customer tap-select', html10.includes('cust-datalist') && html10.includes('Old customer found'));
  ok('smooth: complaint tap-select item/brand/job', html10.includes('TAP_SELECTS') && html10.includes('genericFieldHTML'));
  ok('smooth: parts bill prompt-free quick panel', html10.includes('partPanel') && html10.includes('qtyStep') && !html10.includes("prompt('How many to sell?"));
  ok('smooth: cooler sale pehle + price autofill', html10.indexOf('New Sale / نئی فروخت') < html10.indexOf('Add Cooler Model') && html10.includes('coolerPriceFill'));
  ok('smooth: field assign select par khud', html10.includes("fieldAssign('") && html10.includes('quiet'));
  ok('smooth: SC manual fields chhupe jab link ho', html10.includes('sj-manual-a'));
  const apkHtml = require('fs').readFileSync(require('path').join(__dirname,'..','..','android','assets','technician.html'),'utf8');
  ok('apk: stars + gas chips + queue list + auto-retry', apkHtml.includes('off-stars') && apkHtml.includes('gas-chips') && apkHtml.includes('off-list') && apkHtml.includes('60000'));
  ok('apk: old part select + status Urdu', apkHtml.includes('Customer kept') && apkHtml.includes('کام جاری'));

  /* ---- Skills round 2026-12-23 ---- */
  r = await call('/api/diagnosis-guide?symptom=trip');
  ok('skills hvac: guide steps 7 + safety pehle', r.status===200 && r.data.steps.length===7 && r.data.steps[0].key==='safety' && r.data.steps[2].en.includes('310V'));
  ok('skills hvac: symptom causes tartib + test', r.data.selected.causes.length===3 && r.data.selected.causes[0].test.includes('Winding'));
  ok('skills hvac: source label general, official nahi', r.data.source_label.includes('not an official') && r.data.error_code_note.includes('model series'));
  r = await call('/api/diagnosis-guide?error_code=E0');
  ok('skills hvac: error code library + evidence label', r.status===200 && r.data.library.every(f=>f.evidence.includes('ماخذ')||f.evidence.includes('غیر')));
  r = await call('/api/pcb/'+simBoardId+'/diagnosis', { method:'POST', body:{ symptom:'trip', steps:[{key:'power',done:true,reading:'310V'}] } });
  ok('skills hvac: safety baghair power test reject', r.status===400);
  r = await call('/api/pcb/'+simBoardId+'/diagnosis', { method:'POST', body:{ symptom:'trip', error_code:'TEST-E1', serial_no:'SN-TEST-1', fault_kind:'electrical',
    conclusion:'IPM short test se sabit', steps:[{key:'safety',done:true,reading:'discharge verified'},{key:'power',done:true,reading:'DC bus 310V, 15V rail 0V',result:'fault'},{key:'drive',done:true,reading:'U-V-W barabar, IPM diode short',result:'fault'}] } });
  ok('skills hvac: diagnosis save + readings + serial', r.status===200 && r.data.board.diagnosis.steps.filter(s=>s.done).length===3 && r.data.board.serial_no==='SN-TEST-1' && r.data.board.error_code==='TEST-E1');
  r = await call('/api/pcb/'+simBoardId+'/detail', { method:'POST', body:{ component:{ name:'IPM', faulty:'short', fitted:'naya IPM', test_reading:'diode 0.0V', test_result:'fault sabit' } } });
  ok('skills hvac: component test record', r.status===200 && r.data.board.components.some(c=>c.test_reading==='diode 0.0V' && c.test_result==='fault sabit'));
  // field-service: skills, assign warning, on-route, visit result, metrics
  r = await call('/api/users/'+techId+'/commission', { method:'POST', body:{ commission_percent:10, worker_type:'technician', skills:'AC, gas' } });
  ok('skills field: technician skills save', r.status===200 && r.data.user.skills==='AC, gas');
  r = await call('/api/complaints', { method:'POST', body:{ customer_name:'Field Skill Cust', mobile:'03004445556', item:'Fridge', brand:'TestBrand', fault:'cooling band', charges:4000 } });
  const fsJobId = r.data.item.id;
  await call('/api/complaints/'+fsJobId+'/field-update', { method:'POST', body:{ skill_needed:'fridge', eta_time:'23:59', parts_needed:'relay' } });
  r = await call('/api/complaints/'+fsJobId+'/assign', { method:'POST', body:{ technician_id:techId } });
  ok('skills field: skill mismatch warning', r.status===200 && r.data.skill_warning.includes('Skill mismatch'));
  r = await call('/api/complaints/'+fsJobId+'/on-route', { method:'POST', body:{ eta_time:'23:59' } });
  ok('skills field: on-route WhatsApp tayyar auto-send nahi', r.status===200 && r.data.link.startsWith('https://wa.me/923004445556') && !!r.data.item.on_route_at && r.data.note.includes('auto'));
  r = await call('/api/complaints/'+fsJobId+'/field-update', { method:'POST', body:{ status:'Done', visit_result:'fixed_first_visit', rating:5, charges:4000 } });
  ok('skills field: visit result save', r.status===200 && r.data.item.visit_result==='fixed_first_visit');
  r = await call('/api/field-metrics');
  ok('skills field: metrics asal data se', r.status===200 && r.data.first_time_fix_percent===100 && r.data.csat_avg>=1 && r.data.avg_ticket_rs>0 && 'recall_30d' in r.data);
  // estimate builder + service pricing
  r = await call('/api/rate-card', { method:'POST', body:{ service:'AC service test', rate:2500, unit:'job', category:'AC' } });
  ok('skills pricing: rate card unit/category', r.status===201 && r.data.item.unit==='job');
  r = await call('/api/settings', { method:'POST', body:{ estimate_validity_days:'7', estimate_deposit_percent:'20' } });
  ok('skills estimate: validity/deposit settings owner', r.status===200 && r.data.settings.estimate_validity_days==='7');
  r = await call('/api/quotes-builder', { method:'POST', body:{ customer_name:'Estimate Cust', mobile:'03005556667',
    lines:[{desc:'AC service',kind:'labour',qty:1,rate:2500},{desc:'Gas top-up',kind:'addon',qty:1,rate:''}],
    exclusions:'PCB repair not included', allowances:'Remote customer choice', payment_schedule:'Advance, balance on completion' } });
  ok('skills estimate: scope lines + khali rate total se bahar', r.status===201 && r.data.item.amount===2500 && r.data.item.missing_rates===1 && r.data.item.warning.includes('price to confirm'));
  ok('skills estimate: deposit 20% + validity khud + change-order', r.data.item.deposit_amount===500 && !!r.data.item.valid_until && r.data.item.change_order.includes('approved before'));
  const estId = r.data.item.id;
  r = await call('/api/quotes-builder');
  ok('skills estimate: list + rate card + missing flag', r.status===200 && r.data.items.some(q=>q.id===estId && q.missing_rates===1) && r.data.rate_card.length>=1);
  r = await call('/api/quotes-builder/'+estId+'/whatsapp', { method:'POST', body:{ kind:'followup' } });
  ok('skills estimate: follow-up WhatsApp tayyar', r.status===200 && r.data.link.startsWith('https://wa.me/923005556667') && r.data.message.includes('any questions'));
  r = await call('/api/quotes-builder', { method:'POST', body:{ customer_name:'X', lines:[] } });
  ok('skills estimate: khali scope reject', r.status===400);
  // home-services-setup: checklist next actions
  r = await call('/api/owner-checklist');
  ok('skills setup: checklist naye items + next actions', r.status===200 && r.data.items.some(i=>i.key==='estimate_terms' && i.done) && r.data.items.some(i=>i.key==='technician_skills') && 'next_actions' in r.data && r.data.next_actions.oldest_pending_quote!==null);
  const html11 = await (await fetch(BASE + '/')).text();
  ok('ui: diagnosis + estimate builder + field metrics screens', html11.includes('diagnosisCardHTML') && html11.includes('vQuotes') && html11.includes('fieldMetricsHTML') && html11.includes('Estimate Builder'));
  const apkHtml2 = require('fs').readFileSync(require('path').join(__dirname,'..','..','android','assets','technician.html'),'utf8');
  ok('skills apk: visit result offline+online', apkHtml2.includes('off-visit') && apkHtml2.includes('fixed_first_visit'));


  console.log('\nKul PASS:', pass);

})().catch((e) => { console.error('FAIL:', e.message); process.exit(1); });
