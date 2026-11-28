#!/usr/bin/env python3
# 机构调研 · 人口级重测（替换抽样造成的「样本不足」假象）+ 排除规则组合级重放
#
# 口径锁定（照 reports/org-survey-trace-20261014.md §二/§五，不新造）:
#   决策锚点 = NOTICE_DATE(披露日); 买入 = 披露后首交易日开盘; 卖 = 第1/5交易日收盘
#   成本 = 往返 0.202%; 次日一字板剔除; 基准 = 同池同日等权
#   显著性 = 按披露日聚类 t; 多重比较 = Holm（段内 2 窗口）
#
# 输出三块:
#   A) 事件级痕迹表 (h=1/h=5) x 分段(探索/确认/全量)
#   B) 判决四门槛（照 §五：同向 / |聚类t|>=3.0 / Holm / n>=200）
#   C) 排除规则组合级重放（收录判据②：组合平均差 > 0.202% 往返成本）
#      C1 整池等权重放；C2 固定「20日动量取前10名」选股重放（贴近选股工具的 Top-N 口径）
import sqlite3, json, os, math, random, bisect, sys

DIR = 'ui/_cache/org-survey-confirm'
DB = 'data/quant_data.db'
COST = 0.00202
SEG_MIN = '2024-01-01'
SPLIT = '2025-07-01'          # 探索段 / 确认段 切点（确认段在探索段之后）
EXCLUDE_WINDOWS = [1, 3, 5, 10, 20]
TOPN = 10                    # C2 选股规则: 20 日动量取前 10（先写死, 数字后看）
MOM = 20

pool = json.load(open(os.path.join(DIR,'pool.json')))
POOL = set(pool['codes'])
c = sqlite3.connect(DB)
q = ','.join('?'*len(POOL))

price = {}
for code,d,o,h,l,cl in c.execute(f"select code,trade_date,open,high,low,close from signal_quote where code in ({q})", list(POOL)):
    p = price.setdefault(code, ([],[],[],[],[]))
    p[0].append(d); p[1].append(o); p[2].append(h); p[3].append(l); p[4].append(cl)
for code in list(price):
    p = price[code]
    idx = sorted(range(len(p[0])), key=lambda i: p[0][i])
    price[code] = [[p[k][i] for i in idx] for k in range(5)]

factor = {}
for code,d,f in c.execute(f"select code,date,factor from adj_factor where code in ({q})", list(POOL)):
    fp = factor.setdefault(code, ([],[]))
    fp[0].append(d); fp[1].append(f)
for code in list(factor):
    fp = factor[code]
    idx = sorted(range(len(fp[0])), key=lambda i: fp[0][i])
    factor[code] = [[fp[0][i] for i in idx],[fp[1][i] for i in idx]]

def idx_of(ds, date):
    lo,hi=0,len(ds)-1
    while lo<=hi:
        mid=(lo+hi)//2
        if ds[mid]==date: return mid
        elif ds[mid]<date: lo=mid+1
        else: hi=mid-1
    return None

def factor_at(code, date):
    if code not in factor: return None
    ds,fs = factor[code]
    i = idx_of(ds, date)
    if i is not None: return fs[i]
    j = bisect.bisect_right(ds, date)-1
    return fs[j] if j>=0 else None

def adj_ret(code, d0, d1):
    if code not in price: return None
    ds,op,hi,lo,cl = price[code]
    i0 = idx_of(ds,d0); i1 = idx_of(ds,d1)
    if i0 is None or i1 is None: return None
    o0, c1 = op[i0], cl[i1]
    if not o0 or c1 is None: return None
    f0 = factor_at(code,d0); f1 = factor_at(code,d1)
    if f0 is None or f1 is None or f0==0: return None
    return (c1/o0)*(f1/f0)-1.0

def first_trad_after(code, d):
    if code not in price: return None
    ds = price[code][0]
    j = bisect.bisect_right(ds, d)
    return ds[j] if j < len(ds) else None

def kth_trad_day(code, d0, k):
    if code not in price: return None
    ds = price[code][0]
    j = bisect.bisect_left(ds, d0)
    if j>=len(ds): return None
    t = j+k-1
    return ds[t] if t < len(ds) else None

def is_one_word(code, d):
    if code not in price: return True
    ds,op,hi,lo,cl = price[code]
    i = idx_of(ds,d)
    if i is None: return True
    return hi[i] is not None and lo[i] is not None and abs(hi[i]-lo[i])<1e-9

raw = json.load(open(os.path.join(DIR,'events.json')))
if isinstance(raw, dict): raw = raw.get('events', [])
seen=set(); events=[]
for e in raw:
    code=e['code']; nd=e['noticeDate']
    if code not in POOL or not nd or nd < SEG_MIN: continue
    if (code,nd) in seen: continue
    seen.add((code,nd)); events.append({'code':code,'notice':nd})
print(f"raw rows={len(raw)} folded in-pool events={len(events)}", file=sys.stderr)

cal = sorted({d for p in price.values() for d in p[0] if d >= SEG_MIN})
cal_idx = {d:i for i,d in enumerate(cal)}
print(f"calendar {cal[0]}..{cal[-1]} ({len(cal)} trading days)", file=sys.stderr)

# ---------- A) 事件级痕迹表 ----------
_bench = {}
def pool_bench(buy_d, sell_d):
    k=(buy_d,sell_d)
    if k in _bench: return _bench[k]
    brs=[]
    for pc in POOL:
        r = adj_ret(pc, buy_d, sell_d)
        if r is not None: brs.append(r)
    v = (sum(brs)/len(brs), len(brs)) if len(brs)>=50 else (None, len(brs))
    _bench[k]=v; return v

def trace(window, lo=None, hi=None):
    recs=[]
    for e in events:
        code=e['code']; d=e['notice']
        if lo and d < lo: continue
        if hi and d > hi: continue
        buy = first_trad_after(code, d)
        if buy is None or buy < SEG_MIN: continue
        if is_one_word(code, buy): continue
        sell = kth_trad_day(code, buy, window)
        if sell is None: continue
        er = adj_ret(code, buy, sell)
        if er is None: continue
        pr, nb = pool_bench(buy, sell)
        if pr is None: continue
        recs.append({'code':code,'notice':d,'buy':buy,'sell':sell,'er':er,'pool':pr,
                     'nx':(er-COST)-pr,'gap':er-pr,'window':window})
    return recs

def stats(recs):
    if not recs: return None
    nx=[r['nx'] for r in recs]; n=len(nx)
    mean=sum(nx)/n
    var=sum((x-mean)**2 for x in nx)/(n-1) if n>1 else 0
    se=math.sqrt(var/n); t=mean/se if se>0 else 0
    byd={}
    for r in recs: byd.setdefault(r['notice'],[]).append(r['nx'])
    dm=[sum(v)/len(v) for v in byd.values()]; nd=len(dm)
    dmean=sum(dm)/nd
    dvar=sum((x-dmean)**2 for x in dm)/(nd-1) if nd>1 else 0
    dse=math.sqrt(dvar/nd); tc=dmean/dse if dse>0 else 0
    g1=0.0
    if nd>2:
        for i in range(1,nd): g1+=(dm[i]-dmean)*(dm[i-1]-dmean)
        g1/=(nd-1)
    nwse=math.sqrt(max(dvar/nd+2*g1/nd,1e-12)); tnw=dmean/nwse
    random.seed(20261104); t0=abs(tc); cnt=0; B=2000; ax=[abs(x) for x in nx]
    for _ in range(B):
        bx=[(1 if random.random()<0.5 else -1)*a for a in ax]
        m=sum(bx)/len(bx); v=sum((x-m)**2 for x in bx)/(len(bx)-1); s=math.sqrt(v/len(bx))
        if abs(m/s)>=t0: cnt+=1
    return {'n':n,'n_dates':nd,'mean_nx':mean,'mean_gap':sum(r['gap'] for r in recs)/n,
            'winrate':sum(1 for x in nx if x>0)/n,'t_clustered':tc,'t_nw':tnw,'p_boot':cnt/B}

SEGMENTS = {'explore':(SEG_MIN,'2025-06-30'), 'confirm':(SPLIT,'2026-11-04'), 'full':(SEG_MIN,'2026-11-04')}
out={'cost':COST,'pool':pool['pool_id'],'pool_size':len(POOL),'calendar':[cal[0],cal[-1]],
     'events':len(events),'segments':{},'replay':{},'meta':{'topn':TOPN,'momentum':MOM,'split':SPLIT}}

for seg,(lo,hi) in SEGMENTS.items():
    out['segments'][seg]={}
    for w in (1,5):
        out['segments'][seg][f'h{w}']=stats(trace(w,lo,hi))
for seg in SEGMENTS:
    ps=[(f'h{w}', out['segments'][seg][f'h{w}']['p_boot']) for w in (1,5) if out['segments'][seg][f'h{w}']]
    ps.sort(key=lambda x:x[1]); m=len(ps)
    for rank,(k,p) in enumerate(ps):
        out['segments'][seg][k]['holm_sig']=bool(p <= 0.05/(m-rank))
        out['segments'][seg][k]['holm_thr']=0.05/(m-rank)

# ---------- B) 判决（照 §二十八 §五 四门槛） ----------
# ⚠️ **同向基准 = 原任务F 探索段的符号**，不是本枪两段互相比较。
#   原探索段（1168 池 / n=94）h=1 = **+0.537pp（选强型，候选方向 = 正）** ⇒ 本枪候选仍是「买调研股」。
#   若拿本枪探索段（负）当基准，判据会自我循环 ⇒ 恒「同向」⇒ 假 PASS。已修。
REF_MEAN_PP = 0.537
e1=out['segments']['explore']['h1']; c1_=out['segments']['confirm']['h1']
if e1 and c1_:
    ref_positive = REF_MEAN_PP > 0
    same = (c1_['mean_nx'] > 0) if ref_positive else (c1_['mean_nx'] < 0)
    t_ok=abs(c1_['t_clustered'])>=3.0
    holm_ok=bool(c1_.get('holm_sig')); n_ok=c1_['n']>=200
    out['verdict']={'ref':'任务F 探索段 h=1 = +0.537pp（选强型）⇒ 候选方向 = 正',
        'ref_mean_pp':REF_MEAN_PP,
        'explore_mean_pp':e1['mean_nx']*100,'confirm_mean_pp':c1_['mean_nx']*100,
        'pop_same_dir_explore_vs_confirm':bool((e1['mean_nx']>0)==(c1_['mean_nx']>0)),
        'same_dir_vs_ref':bool(same),'t_ok':bool(t_ok),'holm_ok':holm_ok,'n_ok':bool(n_ok),
        'verdict':'PASS' if (same and t_ok and holm_ok and n_ok) else ('VETO(clean)' if n_ok else 'INSUFFICIENT')}

# ---------- C) 排除规则组合级重放 ----------
# C1 整池等权: 基准=每日买全部有数据的池内股, 规则=剔除「决策日往前 N 个交易日内披露过调研」的股
# C2 Top-N:  固定选股规则「20日动量取前10」, A=不剔除, B=剔除
dayret={}
for code in POOL:
    if code not in price: continue
    ds,op,hi,lo,cl = price[code]
    for i,d in enumerate(ds):
        if d < SEG_MIN: continue
        gi = cal_idx.get(d)
        if gi is None or i+4 >= len(ds): continue
        r = adj_ret(code, d, ds[i+4])
        if r is not None: dayret.setdefault(gi,{})[code]=r
mom={}
for code in POOL:
    if code not in price: continue
    ds,op,hi,lo,cl = price[code]
    for i,d in enumerate(ds):
        if d < SEG_MIN: continue
        gi = cal_idx.get(d)
        if gi is None or i < MOM: continue
        r0 = adj_ret(code, ds[i-MOM], ds[i])
        if r0 is not None: mom.setdefault(gi,{})[code]=r0

# 每票「调研首个可交易日」(global index)
fresh_gi={}
for e in events:
    code=e['code']
    if code not in price: continue
    buy = first_trad_after(code, e['notice'])
    if buy is None: continue
    gi = cal_idx.get(buy)
    if gi is None: continue
    fresh_gi.setdefault(code,[]).append(gi)

for N in EXCLUDE_WINDOWS:
    excl={}
    for code, gis in fresh_gi.items():
        for gi in gis:
            for k in range(N):
                g=gi+k
                if g < len(cal): excl.setdefault(g,set()).add(code)
    # C1
    a1=[]; b1=[]; nd_tot=0; n_drop=0
    for gi, codes in dayret.items():
        if len(codes) < 100: continue
        ex = excl.get(gi,set())
        kept=[r for cd,r in codes.items() if cd not in ex]
        if len(kept) < 100: continue
        a1.append(sum(codes.values())/len(codes)); b1.append(sum(kept)/len(kept))
        nd_tot += len(codes); n_drop += len(codes)-len(kept)
    # C2
    a2=[]; b2=[]; nd2=0; dr2=0
    for gi, mm in mom.items():
        if gi not in dayret: continue
        codes = dayret[gi]
        if len(mm) < 50: continue
        ex = excl.get(gi,set())
        ranked = sorted(mm.items(), key=lambda kv: -kv[1])
        selA = [cd for cd,_ in ranked[:TOPN] if cd in codes]
        selB = [cd for cd,_ in ranked[:TOPN] if cd in codes and cd not in ex]
        if len(selA) < 5 or len(selB) < 5: continue
        a2.append(sum(codes[c] for c in selA)/len(selA)); b2.append(sum(codes[c] for c in selB)/len(selB))
        nd2 += len(selA); dr2 += len(selA)-len(selB)
    entry={}
    if a1:
        d1=(sum(b1)/len(b1))-(sum(a1)/len(a1))
        entry['pool_level']={'days':len(a1),'diff_pp':d1*100,'baseline':sum(a1)/len(a1),
            'filtered':sum(b1)/len(b1),'dropped_pct':(n_drop/nd_tot if nd_tot else 0),
            'clears_cost':bool(abs(d1)>COST)}
    if a2:
        d2=(sum(b2)/len(b2))-(sum(a2)/len(a2))
        entry['topn_momentum']={'days':len(a2),'diff_pp':d2*100,'baseline':sum(a2)/len(a2),
            'filtered':sum(b2)/len(b2),'dropped_pct':(dr2/nd2 if nd2 else 0),
            'clears_cost':bool(abs(d2)>COST)}
    out['replay'][f'N{N}']=entry
    for k,v in entry.items():
        print(f"  replay N={N} {k}: diff={v['diff_pp']:+.4f}pp cost=0.2020pp clears={v['clears_cost']} "
              f"剔除占比={v['dropped_pct']*100:.2f}% days={v['days']}", file=sys.stderr)

json.dump(out, open(os.path.join(DIR,'org-survey-trace-confirm.json'),'w'), ensure_ascii=False, indent=2)

print("\n==== 机构调研 · 人口级重测 (2024-01-01 起, 池=authority 278) ====")
print(f"成本 {COST*100:.3f}%  交易日 {cal[0]}..{cal[-1]} ({len(cal)}天)  折叠事件 {len(events)}")
for seg in SEGMENTS:
    s=out['segments'][seg]; print(f" [{seg}]")
    for w in (1,5):
        r=s[f'h{w}']
        if not r: print(f"   h{w}: 无数据"); continue
        print(f"   h{w}: n={r['n']} 披露日={r['n_dates']} 均值超额={r['mean_nx']*100:+.4f}pp "
              f"毛差={r['mean_gap']*100:+.4f}pp 胜率={r['winrate']*100:.1f}% 聚类t={r['t_clustered']:+.3f} "
              f"NWt={r['t_nw']:+.3f} boot_p={r['p_boot']:.4f} Holm={'✔' if r.get('holm_sig') else '✘'}")
print(" 判决:", json.dumps(out.get('verdict',{}), ensure_ascii=False))
print(" 排除规则组合级重放 (成本线 0.2020pp):")
for k,v in out['replay'].items():
    for kk,vv in v.items():
        print(f"   {k}/{kk}: 组合差 {vv['diff_pp']:+.4f}pp ⇒ {'过线✔' if vv['clears_cost'] else '不过线✘'}")
