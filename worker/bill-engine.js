// All money is integer poisha. D1 batch is the transaction boundary.
export const amount = value => {
 const n=Number(value),v=Math.round(n*100);
 if(!Number.isFinite(n)||n<0||Math.abs(n*100-v)>0.000001||!Number.isSafeInteger(v))throw Error('Enter a valid amount with at most two decimals');
 return v;
};
const integer=v=>{const n=Number(v);if(!Number.isSafeInteger(n)||n<1)throw Error('Enter a positive whole quantity');return n};
const date=v=>{if(!/^\d{4}-\d{2}-\d{2}$/.test(v||'')||new Date(v+'T12:00:00Z').toISOString().slice(0,10)!==v)throw Error('Enter a valid date');return v};
const list=async(db,t)=>(await db.prepare('SELECT * FROM '+t+' ORDER BY id').all()).results;
const active=b=>!b.cancelled;
export function balance(b,bills){return b.cancelled?0:b.total-b.paid-bills.filter(r=>r.original_id===b.id&&active(r)).reduce((n,r)=>n+r.total-r.paid,0)}
export async function mutateBill(db,path,d,user,key,stamp){
 if(!key)throw Error('Missing request identifier');
 const version=(await db.prepare('SELECT revision FROM ledger_revision WHERE id=1').first()).revision;
 if(path==='transaction'&&d.key){const existing=await db.prepare('SELECT id FROM bills WHERE request_key=?').bind(d.key).first();if(existing)return {ok:true,id:existing.id,duplicate:true}}
 const previous=await db.prepare('SELECT result FROM requests WHERE user_id=? AND path=? AND key=?').bind(user.id,path,key).first();
 if(previous)return JSON.parse(previous.result);
 const [bills,lines,products,movements,money,parties]=await Promise.all(['bills','lines','products','movements','money_entries','parties'].map(t=>list(db,t)));
 const statements=[],sql=(s,...args)=>statements.push(db.prepare(s).bind(...args));
 // A stale snapshot aborts the complete batch, including the idempotency record.
 sql('INSERT INTO ledger_assert(ok) SELECT CASE WHEN revision=? THEN 1 ELSE 0 END FROM ledger_revision WHERE id=1',version);
 sql('DELETE FROM ledger_assert');
 sql('UPDATE ledger_write_mode SET enabled=1 WHERE id=1');
 let bill=bills.find(b=>b.id===Number(d.id||d.original_id||d.bill_id)),id=bill?.id;
 const oldBalance=bill?balance(bill,bills):0;
 const old=JSON.stringify({bill,lines:lines.filter(l=>l.bill_id===id),money:money.filter(m=>m.bill_id===id)});
 const isReturn=d.kind==='return'||d.kind==='purchase_return';
 if(path!=='transaction'&&(!bill||(bill.cancelled&&path!=='restore-bill')))throw Error('Bill is missing or cancelled');
 if((path!=='transaction'||d.kind==='purchase'||(isReturn&&bill?.kind==='purchase'))&&user.role!=='owner')throw Error('Owner permission required');
 const paymentFields=()=>{
  d.method=d.method||'cash';d.account=d.method==='qr'?d.account:d.method;
  if(!['cash','bank','bkash','nagad','rocket','qr'].includes(d.method)||!['cash','bank','bkash','nagad','rocket'].includes(d.account)||(d.method==='qr'&&d.account==='cash'))throw Error('Choose a settlement account');
  date(d.day);
 };
 const moneyInsert=(b,n)=>{if(n)sql('INSERT INTO money_entries(bill_id,kind,amount,method,account,day,reference,description,sender,receiver,request_key,account_id,created_by) VALUES(?,?,?,?,?,?,?,?,?,?,?,(SELECT id FROM accounts WHERE system_key=?),?)',b.id,b.kind,n,d.method,d.account,d.day,d.reference||'',d.description||'',d.sender||'',d.receiver||'',key+':money',d.account,user.id)};
 const returned=l=>lines.filter(r=>r.original_line===l.id&&active(bills.find(b=>b.id===r.bill_id)||{})).reduce((n,r)=>n+r.qty,0);
 let newLines=[],changed=false,replaceMoney=true;
 if(path==='restore-bill'){
  if(!bill.cancelled)throw Error('Bill is already active');
  if(bill.original_id&&!bills.some(b=>b.id===bill.original_id&&!b.cancelled))throw Error('Restore the original bill first');
  if(bill.original_id){for(const l of lines.filter(l=>l.bill_id===id)){const orig=lines.find(x=>x.id===l.original_line);if(!orig||returned(orig)+l.qty>orig.qty)throw Error('Restoring would exceed the original quantity')}}
  bill.cancelled=0;changed=true;sql('UPDATE bills SET cancelled=0,cancel_reason=? WHERE id=?','',id);
 }else if(path==='delete-bill'){
  if(!String(d.reason||'').trim())throw Error('Enter a cancellation reason');
  if(bills.some(r=>r.original_id===id&&active(r)))throw Error('Cancel linked returns first');
  if(money.some(m=>m.bill_id===id&&!m.void))throw Error('Reverse linked payments/refunds in Payment transactions first, then cancel this bill');
  bill.cancelled=1;changed=true;
  sql('UPDATE bills SET cancelled=1,cancel_reason=? WHERE id=?',String(d.reason),id);
 }else if(path==='transaction'||path==='edit-bill'){
  paymentFields();
  if(path==='transaction'){
   if(!['sale','purchase','return','purchase_return'].includes(d.kind))throw Error('Invalid bill type');
   if(isReturn&&(!bill||bill.cancelled||!['sale','purchase'].includes(bill.kind)))throw Error('Select an active original bill');
   id=Math.max(0,...bills.map(b=>b.id),...(await list(db,'deleted_bills')).map(b=>b.id))+1;
   const original=bill;
   bill={id,kind:isReturn?(original.kind==='sale'?'return':'purchase_return'):d.kind,party_id:isReturn?original.party_id:Number(d.party_id)||null,original_id:isReturn?original.id:null,paid:0,cancelled:0};
  }else if(!['sale','purchase'].includes(bill.kind))throw Error('Return quantities are immutable; cancel the return and record a correction');
  const existing=lines.filter(l=>l.bill_id===id);
  const oldPaid=bill.paid,oldMethod=bill.method,oldAccount=bill.account||bill.method;
  const seen=new Set();let nextLine=Math.max(0,...lines.map(l=>l.id),(await db.prepare('SELECT line_sequence FROM ledger_revision WHERE id=1').first()).line_sequence);
  for(const x of d.lines||[]){
   const product=products.find(p=>p.id===Number(x.product_id)),qty=integer(x.qty);
   if(!product)throw Error('Product no longer exists');
   let original=null;
   if(isReturn){original=lines.find(l=>l.id===Number(x.original_line)&&l.bill_id===bill.original_id&&l.product_id===product.id);if(!original||seen.has(original.id)||qty+returned(original)>original.qty)throw Error('Return exceeds remaining original quantity');seen.add(original.id)}
   const prior=existing.find(l=>l.id===Number(x.id));
   if(prior&&(prior.product_id!==product.id||seen.has('line'+prior.id)))throw Error('Invalid bill line');
   if(prior)seen.add('line'+prior.id);
   const price=original?original.price:amount(x.price),discount=original?original.discount:amount(x.discount||0);
   if(discount>price)throw Error('Discount exceeds price');
   if(prior&&returned(prior)>qty)throw Error('Quantity cannot be below the quantity already returned');
   newLines.push({id:prior?.id||++nextLine,bill_id:id,product_id:product.id,name:product.name,edition:product.edition||'',qty,price,discount,original_line:original?.id||null,sellable:bill.kind==='purchase_return'||x.sellable!==false?1:0,cost:original?.cost??prior?.cost??product.avg_cost});
  }
  if(!newLines.length)throw Error('Add at least one product');
  if(existing.some(l=>returned(l)&&!newLines.some(n=>n.id===l.id)))throw Error('An item with returns cannot be removed');
  const itemTotal=newLines.reduce((n,l)=>n+l.qty*(l.price-l.discount),0);
  bill.delivery=isReturn?0:amount(d.delivery||0);bill.bill_discount=isReturn?0:amount(d.bill_discount||0);
  if(bill.bill_discount>itemTotal)throw Error('Bill discount exceeds item total');
  // Allocate invoice discount to returns by integer cumulative entitlement, avoiding rounding drift.
  if(isReturn){const original=bills.find(b=>b.id===bill.original_id),base=lines.filter(l=>l.bill_id===original.id).reduce((n,l)=>n+l.qty*(l.price-l.discount),0);
   for(const l of newLines){const orig=lines.find(x=>x.id===l.original_line),q=returned(orig),before=lines.filter(x=>x.bill_id===original.id&&x.id<orig.id).reduce((n,x)=>n+x.qty*(x.price-x.discount),0),allocation=Math.floor((before+orig.qty*(orig.price-orig.discount))*(original.bill_discount||0)/(base||1))-Math.floor(before*(original.bill_discount||0)/(base||1));l.return_discount=Math.floor((q+l.qty)*allocation/orig.qty)-Math.floor(q*allocation/orig.qty)}
  }
  bill.total=itemTotal-bill.bill_discount+bill.delivery-newLines.reduce((n,l)=>n+(l.return_discount||0),0);
  if(!Number.isSafeInteger(bill.total)||bill.total<0)throw Error('Invalid bill total');
  if(!isReturn){bill.party_id=Number(d.party_id)||null;if(bill.party_id&&!parties.some(p=>p.id===bill.party_id&&p.kind===(bill.kind==='sale'?'customer':'supplier')))throw Error('Select a valid customer/supplier');if(bill.kind==='purchase'&&!bill.party_id)throw Error('Select a supplier')}
  const paid=isReturn?Math.max(0,bill.total-Math.max(0,balance(bills.find(b=>b.id===bill.original_id),bills))):d.paid===undefined?bill.total:amount(d.paid);
  if(paid>bill.total)throw Error('Payment exceeds bill total');
  if(isReturn&&d.settlement==='credit'&&paid>0&&!bill.party_id)throw Error('Select a named party before recording credit');
  bill.paid=isReturn&&d.settlement==='credit'?0:paid;
  replaceMoney=path==='transaction'||paid!==oldPaid||d.method!==oldMethod||d.account!==oldAccount;
  bill.inventory_order=bill.inventory_order??Math.max(0,...movements.map(m=>m.ledger_order??m.id))+1;
  sql('UPDATE bills SET inventory_order=? WHERE id=?',bill.inventory_order,id);
  bill.created=date(d.bill_date||d.day)+'T12:00:00+06:00';bill.description=String(d.description||'');bill.method=d.method;bill.tendered=d.tendered===undefined?bill.paid:amount(d.tendered);if(bill.tendered<bill.paid)throw Error('Tendered amount is below payment');
  if(path==='edit-bill'){
   // Void old entries (with history) and replace their aggregate once. No duplicate active payments.
   if(replaceMoney)sql('UPDATE money_entries SET void=1 WHERE bill_id=? AND void=0',id);
   sql('UPDATE bills SET party_id=?,total=?,paid=?,method=?,tendered=?,created=?,delivery=?,bill_discount=?,description=? WHERE id=?',bill.party_id,bill.total,replaceMoney?0:bill.paid,d.method,bill.tendered,bill.created,bill.delivery,bill.bill_discount,bill.description,id);
   // Existing line IDs survive edits so return references remain valid.
   for(const l of existing)if(!newLines.some(n=>n.id===l.id))sql('DELETE FROM lines WHERE id=?',l.id);
  }else{
   sql('INSERT INTO bills(id,kind,party_id,total,paid,method,tendered,created,user_id,original_id,request_key,delivery,bill_discount,description) VALUES(?,?,?,?,0,?,?,?,?,?,?,?,?,?)',id,bill.kind,bill.party_id,bill.total,d.method,bill.tendered,bill.created,user.id,bill.original_id,d.key||key,bill.delivery,bill.bill_discount,bill.description);
   bills.push(bill);
  }
  sql('UPDATE bills SET inventory_order=? WHERE id=?',bill.inventory_order,id);
  if(replaceMoney)moneyInsert(bill,bill.paid);
  sql('UPDATE bills SET account=?,due_date=?,payment_note=? WHERE id=?',d.account,d.due_date===undefined?bill.due_date||null:d.due_date||null,d.description||'',id);
  const party=parties.find(p=>p.id===bill.party_id);
  sql('UPDATE bills SET party_name=?,party_phone=? WHERE id=?',String(d.party_name??bill.party_name??party?.name??''),String(d.party_phone??bill.party_phone??party?.phone??''),id);
  for(const l of newLines)sql('INSERT INTO lines(id,bill_id,product_id,name,edition,qty,price,discount,original_line,sellable,cost,return_discount) VALUES(?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET qty=excluded.qty,price=excluded.price,discount=excluded.discount,name=excluded.name,edition=excluded.edition',l.id,id,l.product_id,l.name,l.edition,l.qty,l.price,l.discount,l.original_line,l.sellable,l.cost,l.return_discount||0);
  sql('UPDATE ledger_revision SET line_sequence=MAX(line_sequence,?) WHERE id=1',nextLine);
  lines.splice(0,lines.length,...lines.filter(l=>l.bill_id!==id),...newLines);
  changed=true;
 }else throw Error('Unsupported bill operation');
 if(changed){
  // Replay inventory in original ledger order, including downstream weighted costs.
  const affected=new Set([...lines.filter(l=>l.bill_id===id).map(l=>l.product_id),...newLines.map(l=>l.product_id),...movements.filter(m=>m.bill_id===id).map(m=>m.product_id)]);
  for(const pid of affected){
   const product=products.find(p=>p.id===pid),priorMoves=movements.filter(m=>m.product_id===pid);
   let stock=product.stock-priorMoves.reduce((n,m)=>n+m.qty,0),cost=priorMoves[0]?.cost??product.avg_cost;
   const events=priorMoves.filter(m=>!m.bill_id).map(m=>({...m,sort:m.ledger_order??m.id}));
   for(const b of bills.filter(active)){
    const ls=lines.filter(l=>l.bill_id===b.id&&l.product_id===pid),oldMoves=priorMoves.filter(m=>m.bill_id===b.id);
    for(let j=0;j<ls.length;j++){const l=ls[j],anchor=oldMoves[j]?.ledger_order??oldMoves[j]?.id??movements.find(m=>m.bill_id===b.id)?.ledger_order;
     events.push({line:l,bill:b,sort:anchor??b.inventory_order??(Math.max(0,...movements.map(m=>m.ledger_order??m.id))+1+b.id/100000+j/100000000)})}
   }
   events.sort((a,b)=>a.sort-b.sort);
   sql('DELETE FROM movements WHERE product_id=? AND bill_id IS NOT NULL',pid);
   for(const e of events){
    if(!e.bill){stock+=e.qty;if(stock<0)throw Error('This change would cause insufficient stock in the inventory history');if(e.reason==='opening'||e.reason==='unit_cost_adjustment')cost=e.cost;continue}
    const l=e.line,b=e.bill,delta=b.kind==='sale'?-l.qty:b.kind==='purchase'?l.qty:b.kind==='purchase_return'?-l.qty:l.sellable?l.qty:0;
    if(b.kind==='purchase'){l.cost=cost;if(stock+delta>0)cost=Math.round((stock*cost+l.qty*(l.price-l.discount))/(stock+delta))}
    else if(b.kind==='sale')l.cost=cost;
    else l.cost=lines.find(o=>o.id===l.original_line)?.cost??l.cost;
    stock+=delta;if(stock<0)throw Error('This change would cause insufficient stock in the inventory history');
    sql('UPDATE lines SET cost=? WHERE id=?',l.cost,l.id);
    if(delta)sql('INSERT INTO movements(product_id,qty,reason,bill_id,created,user_id,cost,ledger_order) VALUES(?,?,?,?,?,?,?,?)',pid,delta,b.kind,b.id,b.created,user.id,l.cost,e.sort);
   }
   sql('UPDATE products SET stock=?,avg_cost=? WHERE id=?',stock,cost,pid);
  }
 }
 // Validate the final financial state within the same transaction, after money triggers.
 if(path==='edit-bill'&&balance(bill,bills)<Math.min(0,oldBalance))throw Error('Edit would create an overpayment; correct linked payments or returns first');
 sql("INSERT INTO ledger_assert(ok) SELECT CASE WHEN EXISTS(SELECT 1 FROM bills WHERE cancelled=0 AND paid>total) THEN 0 ELSE 1 END");
 sql('DELETE FROM ledger_assert');
 sql('UPDATE ledger_write_mode SET enabled=0 WHERE id=1');
 sql('INSERT INTO audit(user_id,action,detail,created) VALUES(?,?,?,?)',user.id,path,JSON.stringify({before:JSON.parse(old),after:{bill,lines:newLines},reason:d.reason||''}),stamp);
 const result={ok:true,id};
 sql('INSERT INTO requests VALUES(?,?,?,?)',user.id,path,key,JSON.stringify(result));
 try{await db.batch(statements)}catch(error){const done=await db.prepare('SELECT result FROM requests WHERE user_id=? AND path=? AND key=?').bind(user.id,path,key).first();if(done)return JSON.parse(done.result);if(String(error.message).includes('ok=1'))throw Error('The ledger changed while saving. Reload the bill and try again.');throw error}
 return result;
}
