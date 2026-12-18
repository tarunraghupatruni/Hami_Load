function idFrom(response, property) {
  const data = response?.data || response;
  const item = data?.[property] || data;
  const id = item?.id || item?._id;
  if (!id) throw new Error('Missing ID for created ' + property);
  return id;
}

function quickLogAnswer(field, date) {
  const validation = field.validation || {};
  const type = String(field.type || '').toLowerCase().replace(/[-_ ]/g, '');
  const options = (field.options || [])
    .filter(option => option?.enabled !== false)
    .map(option => typeof option === 'object' ? option.value : option)
    .filter(option => option !== undefined && option !== null && option !== '');
  if (['select','dropdown','radio','singleselect','choice','multiplechoice','multiselect','checkboxgroup'].includes(type) ||
      (type === 'checkbox' && options.length)) {
    const many = ['multiselect','multiplechoice','checkboxgroup','checkbox'].includes(type);
    const minimum = many ? Math.max(1, Number(validation.minItems) || 1) : 1;
    if (options.length < minimum) return undefined;
    return many ? options.slice(0, minimum) : options[0];
  }
  if (field.defaultValue !== undefined && field.defaultValue !== null && field.defaultValue !== '' &&
      !['date','datetime','datetimelocal','time','attachment','file','image','photo'].includes(type)) return field.defaultValue;
  if (['text','textarea','string','shorttext','longtext'].includes(type)) {
    if (validation.pattern) return undefined;
    const minimum = Math.max(1, Number(validation.minLength) || 1);
    const maximum = Math.min(256, Number(validation.maxLength) || 256);
    if (minimum > maximum) return undefined;
    return 'Synthetic QA test answer'.padEnd(minimum,'x').slice(0,maximum);
  }
  if (['number','numeric','integer','decimal','slider','range','rating'].includes(type)) {
    const lower = validation.min ?? validation.minimum ?? field.min;
    const upper = validation.max ?? validation.maximum ?? field.max;
    const minimum = lower == null ? 0 : Number(lower);
    const maximum = upper == null ? Infinity : Number(upper);
    const answer = type === 'integer' ? Math.ceil(minimum) : minimum;
    return Number.isFinite(answer) && answer <= maximum ? answer : undefined;
  }
  if (['checkbox','toggle','boolean','switch'].includes(type)) return true;
  if (type === 'date') return date.toISOString().slice(0,10);
  if (type === 'time') return date.toISOString().slice(11,16);
  if (type === 'datetimelocal') return date.toISOString().slice(0,16);
  if (type === 'datetime') return date.toISOString();
  return undefined;
}

export function selectQuickLogForm(sections, date) {
  for (const section of sections || []) {
    const config = section.configuration;
    if (!section.categoryId || config?.enabled === false || !Array.isArray(config?.fields)) continue;
    const fields = config.fields.filter(field => field.enabled !== false && field.visible !== false && field.required);
    const answers = {};
    let supported = true;
    for (const field of fields) {
      const answer = quickLogAnswer(field, date);
      if (!field.key || answer === undefined) {
        supported = false;
        break;
      }
      answers[field.key] = answer;
    }
    if (supported) return {section, answers};
  }
  return null;
}
export function runQuickLogs(api, token, profile) {
  const request = (method, path, step, input = {}) => api(method, '/user/' + path, 'Quick Logs: ' + step, {token, ...input});
  request('GET', 'quick_log_categories', 'list health categories', {query:{type:'health'}});
  const configuration = request('GET', 'quick_log_configurations', 'read profile configuration', {
    query:{profileId:profile.id},
  });
  const sections = configuration.data?.sections ?? configuration.sections;
  const forms = Array.isArray(sections) ? sections : [];
  const now = new Date();
  const selected = selectQuickLogForm(forms, now);
  if (!selected) {
    const requirements = forms.flatMap(form => (form.configuration?.fields || [])
      .filter(field => field.required && field.enabled !== false && field.visible !== false)
      .map(field => field.key + ':' + field.type));
    return 'Quick Logs: no usable form for ' + profile.name +
      ' (required fields: ' + (requirements.slice(0,12).join(', ') || 'none returned') + '; sections: ' + forms.length + ')';
  }
  const {section, answers} = selected;
  request('GET', 'quick_log_fields/{id}', 'read category fields', {
    path:{id:section.categoryId},
    expectedConflict:'Use quick_log_configurations with an authorized profile for versioned forms',
  });
  const identity = profile.name === 'child' ? {childId:profile.id} : {dependentId:profile.id};
  const loggedAt = now.toISOString();
  const log = request('POST', 'quick_logs', 'create entry', {body:{
    ...identity, categoryId:section.categoryId, configurationVersion:section.configurationVersion,
    loggedAt, answers,
  }});
  const path = {id:idFrom(log,'quickLog')};
  try {
    request('GET', 'quick_logs', 'list entries');
    request('GET', 'quick_logs/{id}', 'read created entry', {path});
    request('PATCH', 'quick_logs/{id}', 'update created entry', {
      path, body:{loggedAt:new Date(Date.parse(loggedAt)-60000).toISOString(),answers},
    });
  } finally {
    request('DELETE', 'quick_logs/{id}', 'delete created entry', {path});
  }
}

export function runFinance(api, token, receiptFile, label, reuseTestBudget = false) {
  const request = (method,path,step,input={}) => api(method, '/user/hami-finance/' + path,
    'Hami Finance: ' + step, {token, ...input});
  const date = days => new Date(Date.now()+days*86400000).toISOString().slice(0,10);
  const today = date(0);
  const budget = {month:today.slice(0,7)};
  const note = 'Synthetic QA ' + label;
  request('GET','members','list members');
  request('GET','dashboard','read dashboard');
  request('GET','expenses','list expenses');
  const expense = {expenseId:idFrom(request('POST','expenses','create expense',{
    body:{title:note+' medicine',amount:100,date:today,category:'medicines',memberId:'family'},
  }), 'expense')};
  try {
    request('POST','expenses/{expenseId}/receipt','upload test receipt',{
      path:expense,multipart:{file:receiptFile,receiptName:'hami-qa-receipt.png'},
    });
    request('GET','expenses/{expenseId}/receipt','read test receipt',{path:expense});
    request('PATCH','expenses/{expenseId}','update expense',{path:expense,body:{amount:110}});
  } finally {
    request('DELETE','expenses/{expenseId}','delete created expense',{path:expense});
  }

  const previousBudget = request('GET','budgets/{month}','read monthly budget',{path:budget});
  if (previousBudget.data?.budget && !reuseTestBudget) throw new Error('Hami Finance: existing monthly budget found on a new test patient');
  request('PUT','budgets/{month}','save test monthly budget',{path:budget,body:{total:1000,allocations:{}}});

  request('GET','policies','list policies');
  const coverage = {name:note+' policy',provider:'QA Test Insurer',type:'Individual',
    policyNumber:'QA-'+label,startDate:today,endDate:date(365),renewalDate:date(365),
    members:'1',sumInsured:10000,premium:500};
  const policy = {policyId:idFrom(request('POST','policies','create synthetic policy',{body:coverage}),'policy')};
  request('PUT','policies/{policyId}','update policy',{path:policy,body:{...coverage,premium:510}});
  request('POST','claims','record synthetic claim',{
    body:{policyId:policy.policyId,title:note+' claim',amount:50,submittedOn:today,reference:'QA-'+label},
  });
  request('GET','claims','list claims');
  request('GET','claims/summary','read claims summary');
  const disposable = {policyId:idFrom(request('POST','policies','create removable test policy',{
    body:{...coverage,name:note+' removable policy',policyNumber:coverage.policyNumber+'-delete'},
  }), 'policy')};
  request('DELETE','policies/{policyId}','delete policy without claims',{path:disposable});

  request('GET','savings-goals','list savings goals');
  const goal = {goalId:idFrom(request('POST','savings-goals','create savings goal',{
    body:{title:note+' emergency savings',target:1000,targetDate:date(30),kind:'emergency'},
  }), 'goal')};
  try {
    request('PATCH','savings-goals/{goalId}','update savings goal',{path:goal,body:{target:1100}});
    request('POST','savings-goals/{goalId}/contributions','record savings contribution',{path:goal,body:{amount:50}});
  } finally {
    request('DELETE','savings-goals/{goalId}','delete created savings goal',{path:goal});
  }

  request('GET','payments','list payment reminders');
  const reminder = {title:note+' insurance reminder',category:'insurance',amount:100,dueDate:date(5),note:'QA ledger entry'};
  const payment = {paymentId:idFrom(request('POST','payments','create payment reminder',{body:reminder}),'payment')};
  request('PATCH','payments/{paymentId}','update payment reminder',{path:payment,body:{...reminder,dueDate:date(6),note:'Updated QA ledger entry'}});
  request('POST','payments/{paymentId}/snooze','snooze payment reminder',{path:payment,body:{dueDate:date(7)}});
  const markedPaid = request('POST','payments/{paymentId}/pay','mark synthetic finance reminder paid',{path:payment});
  if (markedPaid.data?.payment?.status !== 'completed') {
    throw new Error('Hami Finance: synthetic payment reminder did not reach completed status');
  }
}
