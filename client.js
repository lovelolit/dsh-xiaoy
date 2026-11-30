window.__ModuleLoader__.load({
  id: 'dsh-xiaoy',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const API = '/dsh-xiaoy/api';

    const css = {
      wrap: { display: 'flex', flexDirection: 'column', gap: 14, padding: '4px 2px 18px' },
      card: {
        border: '1px solid var(--dsh-border, rgba(127,127,127,.28))',
        borderRadius: 12,
        padding: '12px 14px',
        display: 'flex',
        flexDirection: 'column',
        gap: 10,
        background: 'var(--dsh-surface, transparent)',
      },
      title: { fontSize: 14, fontWeight: 600, display: 'flex', alignItems: 'center', gap: 8 },
      sub: { fontSize: 12, opacity: 0.65, lineHeight: 1.5 },
      row: { display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' },
      label: { fontSize: 12.5, minWidth: 84, opacity: 0.8 },
      input: {
        flex: 1,
        minWidth: 180,
        padding: '6px 9px',
        fontSize: 12.5,
        borderRadius: 8,
        border: '1px solid var(--dsh-border, rgba(127,127,127,.35))',
        background: 'transparent',
        color: 'inherit',
      },
      btn: {
        padding: '6px 12px',
        fontSize: 12.5,
        borderRadius: 8,
        cursor: 'pointer',
        border: '1px solid var(--dsh-border, rgba(127,127,127,.35))',
        background: 'transparent',
        color: 'inherit',
      },
      primary: { background: 'var(--dsh-accent, #4f9cff)', color: '#fff', borderColor: 'transparent' },
      dot: (ok) => ({
        width: 8,
        height: 8,
        borderRadius: 8,
        background: ok ? '#3ecf8e' : '#e2564d',
        flex: 'none',
      }),
      kv: { display: 'flex', gap: 8, alignItems: 'center', fontSize: 12.5, lineHeight: 1.7 },
    };

    function useJson(path, init) {
      const [data, setData] = React.useState(null);
      const [err, setErr] = React.useState('');
      const load = React.useCallback(async () => {
        try {
          const r = await fetch(API + path, init);
          const j = await r.json();
          setData(j);
          setErr('');
          return j;
        } catch (e) {
          setErr(String(e && e.message));
          return null;
        }
      }, [path]);
      React.useEffect(() => {
        load();
      }, [load]);
      return [data, load, err, setData];
    }

    async function post(path, body) {
      const r = await fetch(API + path, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body || {}),
      });
      return r.json();
    }

    function Card(props) {
      return h('div', { style: css.card }, props.children);
    }

    function Field(props) {
      return h(
        'div',
        { style: css.row },
        h('span', { style: css.label }, props.label),
        h('input', {
          style: css.input,
          value: props.value == null ? '' : props.value,
          placeholder: props.placeholder || '',
          onChange: (e) => props.onChange(e.target.value),
        }),
        props.children,
      );
    }


function Settings() {
      const [state, reload] = useJson('/state');
      const [check, doCheck] = useJson('/check');
      const [form, setForm] = React.useState(null);
      const [say, setSay] = React.useState('');
      const [reply, setReply] = React.useState('');
      const [busy, setBusy] = React.useState('');
      const [note, setNote] = React.useState('');
      const [probe, setProbe] = React.useState('');
      const [picks, setPicks] = React.useState(null);
      const [inst, setInst] = React.useState(null);

      React.useEffect(() => {
        if (state && state.settings && !form) setForm({ ...state.settings });
      }, [state, form]);

      if (!form) return h('div', { style: css.sub }, '正在读取…');

      const set = (k, v) => setForm({ ...form, [k]: v });
      const save = async () => {
        setBusy('save');
        const r = await post('/settings', {
          baseURL: form.baseURL,
          apiKey: form.apiKey,
          model: form.model,
          temperature: Number(form.temperature) || 0.7,
          maxTokens: Number(form.maxTokens) || 400,
          personaFiles: form.personaFiles,
          memoryDir: form.memoryDir,
          petMemoryDir: form.petMemoryDir,
          memoryTopK: Number(form.memoryTopK) || 5,
          distillDays: Number(form.distillDays) || 7,
          distillOnExit: form.distillOnExit !== false,
          reactTask: form.reactTask !== false,
          reactTaskProgress: form.reactTaskProgress !== false,
          watchOnlyGame: form.watchOnlyGame !== false,
          pet: form.pet,
        });
        setBusy('');
        setNote(r.ok ? '设置已保存' : '保存失败：' + r.error);
        reload();
      };
      const runCheck = async () => {
        setBusy('check');
        await doCheck();
        setBusy('');
      };
      // 一键安装：跑 tools/setup.py --install，装完立刻再自查一遍
      const runInstall = async () => {
        setBusy('install');
        setInst({ running: true });
        let r = null;
        try {
          r = await post('/setup', {});
        } catch (e) {
          r = { ok: false, output: String((e && e.message) || e) };
        }
        setInst({ running: false, ok: !!r.ok, already: !!r.already, output: r.output || '', code: r.code });
        setNote(r.already ? '依赖已安装' : r.ok ? '依赖装完了，已重新自查' : '安装没跑完，看下面那几行输出');
        setBusy('');
        await doCheck();
        reload();
      };
      const testSay = async () => {
        setBusy('say');
        const r = await post('/chat', { text: say || '你好呀' });
        setBusy('');
        setReply(r.ok ? r.reply : '没成：' + r.error);
      };
      const petSave = async (patch) => {
        const r = await post('/pet', patch);
        setNote(r.ok ? '桌宠已更新' : '桌宠没更新：' + r.error);
        reload();
      };
      const testMem = async () => {
        setBusy('mem');
        try {
          const r = await fetch(API + '/memory?q=' + encodeURIComponent(probe || '今天在忙什么'));
          setPicks(await r.json());
        } catch (e) {
          setPicks({ ok: false, error: String(e && e.message) });
        }
        setBusy('');
      };
      const runDistill = async (auto) => {
        setBusy('distill');
        const r = await post('/distill', { auto: auto ? '1' : '' });
        setBusy('');
        if (r.skipped) setNote(r.skipped === 'no-new' ? '还没有新互动，跳过' : r.skipped === 'off' ? '自动提炼是关着的' : '跳过：' + r.skipped);
        else setNote(r.ok ? '已交给后台，几秒后看上面那行' : '提炼没起来：' + r.error);
        setTimeout(() => { if (auto) reload(); }, 9000);
      };
      const toggleDistill = async () => {
        const next = form.distillOnExit === false;
        set('distillOnExit', next);
        const r = await post('/settings', { distillOnExit: next });
        setNote(r.ok ? `关闭时${next ? '自动提炼' : '不再提炼'}` : '没改成功：' + r.error);
      };
      // 桌宠跟着 DSH 的活儿回应（开始 / 进行中 / 结束）
      const toggleReact = async () => {
        const next = form.reactTask === false;
        set('reactTask', next);
        const r = await post('/settings', { reactTask: next });
        setNote(r.ok ? `按 DSH 状态回应：${next ? '开' : '关'}` : '没改成功：' + r.error);
      };
      // 只在游戏模式看屏幕（非游戏模式不截屏、不费 CPU）
      const toggleWatchOnly = async () => {
        const next = form.watchOnlyGame === false;
        set('watchOnlyGame', next);
        const r = await post('/settings', { watchOnlyGame: next });
        setNote(r.ok ? `只在游戏模式看屏幕：${next ? '开' : '关'}` : '没改成功：' + r.error);
      };

      const ep = state?.endpoint || {};
      const pet = state?.pet || {};

      return h(
        'div',
        { style: css.wrap },
        h(
          Card,
          null,
          h('div', { style: css.title }, '小Y'),
          h(
            'div',
            { style: css.sub },
            '这里是小Y自己的设置：模型接口、人设、会话、桌宠、环境自查。改完点各卡右上角的按钮，不用重启。',
          ),
        ),

        h(
          Card,
          null,
          h('div', { style: css.title }, '模型接口'),
          h(
            'div',
            { style: css.sub },
            '现在识别到：',
            ep.detected?.provider || '（没读到）',
            ' / ',
            ep.detected?.model || '（没读到）',
            ' · 来自 ',
            ep.detected?.profile ? 'profile ' + ep.detected.profile : '—',
            ep.hasKey ? ' · 有 key' : ' · 没有 key',
          ),
          h(Field, { label: '接口地址', value: form.baseURL, placeholder: ep.detected?.baseURL || 'https://…/v1', onChange: (v) => set('baseURL', v) }),
          h(Field, { label: '模型名', value: form.model, placeholder: ep.detected?.model || 'deepseek-v4.1-flash-1017', onChange: (v) => set('model', v) }),
          h(Field, { label: 'API Key', value: form.apiKey, placeholder: '留空就用 DSH 现有的（不写进文件）', onChange: (v) => set('apiKey', v) }),
          h(
            'div',
            { style: css.row },
            h('button', { style: { ...css.btn, ...css.primary }, onClick: save, disabled: busy === 'save' }, busy === 'save' ? '保存中…' : '保存'),
            h('button', { style: css.btn, onClick: () => setForm({ ...form, baseURL: '', model: '', apiKey: '' }) }, '用 DSH 当前配置'),
            h('span', { style: css.sub }, '本地模型也行：填 http://127.0.0.1:11434/v1 之类'),
          ),
          h(
            'div',
            { style: css.row },
            h('input', { style: css.input, value: say, placeholder: '说一句话试试', onChange: (e) => setSay(e.target.value) }),
            h('button', { style: css.btn, onClick: testSay, disabled: busy === 'say' }, busy === 'say' ? '等它想…' : '试一句'),
          ),
          reply ? h('div', { style: { ...css.sub, color: 'inherit', opacity: 1 } }, '它说：' + reply) : null,
        ),

        h(
          Card,
          null,
          h('div', { style: css.title }, '人设'),
          h('div', { style: css.sub }, '外接路径，改了文件就改人格，不用重装。'),
          (form.personaFiles || []).map((p, i) =>
            h(
              'div',
              { style: css.row, key: i },
              h('input', {
                style: css.input,
                value: p,
                onChange: (e) => {
                  const next = [...form.personaFiles];
                  next[i] = e.target.value;
                  set('personaFiles', next);
                },
              }),
              h('button', { style: css.btn, onClick: () => set('personaFiles', form.personaFiles.filter((_, j) => j !== i)) }, '去掉'),
            ),
          ),
          h(
            'div',
            { style: css.row },
            h('button', { style: css.btn, onClick: () => set('personaFiles', [...(form.personaFiles || []), '']) }, '加一条'),
            h('button', { style: css.btn, onClick: save }, '保存'),
          ),
          h(
            'div',
            { style: css.sub },
            (state.persona || []).map((p) => `${p.path.split('\\').pop()}：${p.exists ? p.chars + ' 字' : '不存在'}`).join(' · '),
          ),
        ),

        h(
          Card,
          null,
          h('div', { style: css.title }, '会话与对话'),
          h('div', { style: css.sub }, '会话在插件内部，不占 DSH 的会话列表；最近 10 轮会带进上下文。对话框每天第一次打开时自动清空一次。'),
          h(
            'div',
            { style: css.row },
            h('button', { style: css.btn, onClick: async () => { await post('/session', {}); setNote('上下文与对话框都已清空'); } }, '清空（上下文＋对话框）'),
            h('button', { style: css.btn, onClick: async () => { await post('/clear-dialog', {}); setNote('对话框已清空（上下文还在）'); } }, '只清对话框'),
            h('span', { style: css.sub }, note),
          ),
        ),

        h(
          Card,
          null,
          h('div', { style: css.title }, '记忆'),
          h(
            'div',
            { style: css.sub },
            `家里那份只读：每轮按这句话翻 ${form.memoryTopK || 5} 行塞进上下文；你跟她说的话全量记在自己的目录里，点「提炼」才进摘要。`,
          ),
          h(Field, { label: '记忆目录', value: form.memoryDir || '', placeholder: '插件的 data/memory 目录', onChange: (v) => set('memoryDir', v) }),
          h(Field, { label: '桌宠记忆目录', value: form.petMemoryDir || '', placeholder: '插件的 data/memory/pet 目录', onChange: (v) => set('petMemoryDir', v) }),
          h(
            'div',
            { style: css.row },
            h('span', { style: css.sub }, '提炼回溯几天'),
            h('input', {
              style: { ...css.input, width: 70 },
              type: 'number',
              min: 1,
              max: 60,
              value: form.distillDays ?? 7,
              onChange: (e) => set('distillDays', Number(e.target.value) || 7),
            }),
            h('button', { style: css.btn, onClick: save, disabled: busy === 'save' }, busy === 'save' ? '保存中…' : '保存'),
          ),
          h(
            'div',
            { style: css.row },
            h('span', { style: css.sub }, `关闭时自动提炼：${form.distillOnExit === false ? '关' : '开'}`),
            h('button', { style: css.btn, onClick: toggleDistill }, form.distillOnExit === false ? '打开' : '关掉'),
            h('button', { style: css.btn, onClick: () => runDistill(false), disabled: busy === 'distill' }, busy === 'distill' ? '提炼中…' : '现在提炼一次'),
          ),
          h(
            'div',
            { style: css.sub },
            picks && picks.distill && picks.distill.at
              ? `上次提炼 ${picks.distill.at}：${picks.distill.ok ? `${picks.distill.entries} 条 / 归档 ${picks.distill.archived} 个文件` : '失败 · ' + (picks.distill.error || '')}`
              : '还没提炼过。关掉 DSH 时会自动跑一次；没新互动就跳过，不花 token。',
          ),
          h(
            'div',
            { style: css.row },
            h('span', { style: css.sub }, '每轮翻几行'),
            h('input', {
              style: { ...css.input, width: 80 },
              type: 'number',
              min: 0,
              max: 12,
              value: form.memoryTopK ?? 5,
              onChange: (e) => set('memoryTopK', Number(e.target.value) || 0),
            }),
            h('button', { style: css.btn, onClick: save, disabled: busy === 'save' }, busy === 'save' ? '保存中…' : '保存'),
          ),
          h(
            'div',
            { style: css.row },
            h('input', { style: css.input, value: probe, placeholder: '试一句，看能翻到什么（如：我明天要出门）', onChange: (e) => setProbe(e.target.value) }),
            h('button', { style: css.btn, onClick: testMem, disabled: busy === 'mem' }, busy === 'mem' ? '翻…' : '试一试'),
          ),
          picks && picks.ok
            ? h(
                'div',
                { style: css.sub },
                `记忆里 ${picks.lines} 行 / ${picks.files} 个文件 · 这次翻到 ${picks.picks.length} 行`,
                picks.picks.map((p, i) => h('div', { key: i, style: { ...css.sub, opacity: 1 } }, `· ${p.s}`)),
              )
            : picks && !picks.ok
              ? h('div', { style: { ...css.sub, color: '#e2564d' } }, '翻不到：' + picks.error)
              : null,
        ),

        h(
          Card,
          null,
          h('div', { style: css.title }, '桌宠'),
          h('div', { style: css.sub }, `当前：${pet.display === 'on' ? '在桌上' : '躲起来了'} · 大小 ${pet.size || '—'} · 走动权重 ${pet.weights?.move ?? '—'} · 碎碎念 ${pet.whisper?.on ? `每 ${pet.whisper.everyMin} 分钟` : '关'}`),
          h(
            'div',
            { style: css.row },
            ['on', 'off'].map((d) =>
              h('button', { key: d, style: { ...css.btn, ...(pet.display === d ? css.primary : {}) }, onClick: () => petSave({ display: d }) }, d === 'on' ? '到桌上来' : '躲起来'),
            ),
            [280, 360, 440].map((s) =>
              h('button', { key: s, style: { ...css.btn, ...(pet.size === s ? css.primary : {}) }, onClick: () => petSave({ size: s }) }, String(s)),
            ),
          ),
          h(
            'div',
            { style: css.row },
            h('span', { style: css.label }, '走动权重'),
            h('input', {
              style: { ...css.input, maxWidth: 90 },
              value: form.pet?.weights?.move ?? 5,
              onChange: (e) => set('pet', { ...(form.pet || {}), weights: { ...(form.pet?.weights || {}), move: Number(e.target.value) || 0 } }),
            }),
            h('button', { style: css.btn, onClick: () => petSave({ weights: form.pet?.weights || {} }) }, '应用'),
            h('span', { style: css.sub }, '越大越爱自己走'),
          ),
          h(
            'div',
            { style: css.row },
            h('span', { style: css.label }, '碎碎念'),
            h('button', { style: { ...css.btn, ...(pet.whisper?.on ? css.primary : {}) }, onClick: () => petSave({ whisper: { ...(pet.whisper || {}), on: !pet.whisper?.on } }) }, pet.whisper?.on ? '开着' : '关着'),
            h('input', {
              style: { ...css.input, maxWidth: 80 },
              value: pet.whisper?.everyMin ?? 20,
              onChange: (e) => petSave({ whisper: { ...(pet.whisper || {}), on: true, everyMin: Math.max(3, Number(e.target.value) || 20) } }),
            }),
            h('span', { style: css.sub }, '分钟一句'),
            h('button', { style: { ...css.btn, ...(pet.fixed ? css.primary : {}) }, onClick: () => petSave({ fixed: !pet.fixed }) }, pet.fixed ? '钉住中' : '钉住不动'),
            h('button', { style: css.btn, onClick: () => petSave({ display: 'on', action: 'say' }) }, '先说一句'),
          ),
          h(
            'div',
            { style: css.row },
            h('span', { style: css.label }, '音色'),
            [['own', '小Y'], ['kotone', '渊上琴音（日语）'], ['arona', '阿洛娜（日语）'], ['mika', '圣园未花（日语）']].map(([k, label]) =>
              h(
                'button',
                {
                  key: k,
                  style: { ...css.btn, ...((pet.voiceChar || 'own') === k && (pet.voiceName || '') === 'own' ? css.primary : {}) },
                  onClick: () => petSave({ voiceName: 'own', voiceChar: k }),
                },
                label,
              ),
            ),
            h(
              'button',
              {
                style: { ...css.btn, ...((pet.voiceName || 'own') !== 'own' ? css.primary : {}) },
                onClick: () => petSave({ voiceName: 'zh-CN-XiaoyiNeural', voiceChar: 'own' }),
              },
              '系统音',
            ),
            h('span', { style: css.sub }, '换音色要重新加载权重，第一次约 5–6 秒；日语角色会把中文先翻成日语'),
          ),
          h(
            'div',
            { style: css.row },
            h('span', { style: css.label }, '跟着 DSH 的活儿回应'),
            h('button', { style: { ...css.btn, ...(form.reactTask !== false ? css.primary : {}) }, onClick: toggleReact }, form.reactTask !== false ? '开着' : '关着'),
            h('span', { style: css.sub }, '任务开始 / 进行中 / 结束时冒一句，只出气泡不出声'),
          ),
          h(
            'div',
            { style: css.row },
            h('span', { style: css.label }, '只在游戏模式看屏幕'),
            h('button', { style: { ...css.btn, ...(form.watchOnlyGame !== false ? css.primary : {}) }, onClick: toggleWatchOnly }, form.watchOnlyGame !== false ? '开着' : '关着'),
            h('span', { style: css.sub }, '关掉后非游戏模式也会截屏陪看'),
          ),
          state?.task
            ? h(
                'div',
                { style: css.sub },
                `已回应：开始 ${state.task.start || 0} 次 / 进行中 ${state.task.during || 0} 次 / 结束 ${state.task.done || 0} 次 / 出错 ${state.task.fail || 0} 次${state.task.running ? ` · 现在 ${state.task.running} 个在跑` : ''}`,
              )
            : null,
        ),

        h(
          Card,
          null,
          h('div', { style: css.title }, '安装依赖'),
          h(
            'div',
            { style: css.row },
            h(
              'button',
              { style: css.btn, onClick: runInstall, disabled: busy === 'install' },
              busy === 'install' ? '正在装…' : '一键安装',
            ),
            h('span', { style: css.sub }, '装播放器和陪看要用的 Python 包（numpy、soundcard、Pillow、rapidocr、faster-whisper、edge-tts），装完自动查一遍'),
          ),
          inst
            ? h(
                'div',
                { style: { ...css.sub, marginTop: 8, whiteSpace: 'pre-wrap', fontFamily: 'ui-monospace, monospace', opacity: inst.ok ? 0.7 : 0.9 } },
                inst.running ? '正在装，可能要几分钟…' : (inst.output || (inst.ok ? '装完了' : '没装成')),
              )
            : null,
        ),

        h(
          Card,
          null,
          h('div', { style: css.title }, '环境自查'),
          h(
            'div',
            { style: css.row },
            h('button', { style: css.btn, onClick: runCheck, disabled: busy === 'check' }, busy === 'check' ? '检查中…' : '查一遍'),
          ),
          (check?.items || []).map((it) =>
            h(
              'div',
              { style: css.kv, key: it.name },
              h('span', { style: css.dot(it.ok) }),
              h('span', { style: { minWidth: 84 } }, it.name),
              h('span', { style: { opacity: 0.7 } }, it.detail),
            ),
          ),
        ),
      );
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        // 设置左侧导航里直接多一项「小Y」——和「IM机器人」(order 21)「刷抖音」(31)「喵记忆」(35) 同一套注册方式，
        // 都在 settings.section 槽位上（用户 2026-11-30 要求：装在设置里，跟这几个插件的设置排在一起）。
        ctx.slots.inject('settings.section', () => {
          ctx.slots.register({ name: 'settings.section', id: 'dsh-xiaoy', order: 36, label: () => '小Y' }, Settings);
        });
      },
    };
  },
});
