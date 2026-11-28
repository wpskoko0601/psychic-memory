# 自动迭代 20261127-111508

## 1. 冠军备份
selected_features_training_data_fund.json, best_params_training_data_fund.json, lgb_excess10d_20261123_145820.pkl, xgb_excess10d_20261123_145949.pkl

## 步骤 data
退出码 0
```
30645 行）

=== 4/4 新旧结构对比 ===
  旧列数 60 / 新列数 60
  列集合完全一致
  amount_ratio_5_20_neutral: 原始-中性相关 旧=0.9146 → 新=0.9146
  dividend_yield_neutral: 原始-中性相关 旧=0.9611 → 新=0.9611
  ma_position_20_neutral: 原始-中性相关 旧=0.9127 → 新=0.9127
  momentum_20_neutral: 原始-中性相关 旧=0.9232 → 新=0.9232
  net_margin_neutral: 原始-中性相关 旧=0.9970 → 新=0.9970
  op_margin_neutral: 原始-中性相关 旧=0.9971 → 新=0.9971
  pb_lf_neutral: 原始-中性相关 旧=0.8919 → 新=0.8919
  pcf_ttm_neutral: 原始-中性相关 旧=0.9945 → 新=0.9945
  pe_ttm_neutral: 原始-中性相关 旧=0.9953 → 新=0.9953
  profit_yoy_neutral: 原始-中性相关 旧=0.9957 → 新=0.9957
  ps_ttm_neutral: 原始-中性相关 旧=0.9673 → 新=0.9673
  revenue_yoy_neutral: 原始-中性相关 旧=0.9747 → 新=0.9747
  roa_neutral: 原始-中性相关 旧=0.8933 → 新=0.8933
  roe_neutral: 原始-中性相关 旧=0.8849 → 新=0.8849
  volatility_20_neutral: 原始-中性相关 旧=0.8485 → 新=0.8485

完成

```

## 步骤 select_tune
退出码 0
```
mples': 100, 'reg_alpha': 0.0, 'reg_lambda': 1.0}
LGB 折内 CV RMSE: 0.061857
在训练段上做最终特征选择...
  1/3 单因子 IC...
  2/3 互信息...
  3/3 RF 重要性...
  选中 33 个
XGB 留出段 RMSE: 0.076554  日频IC: 0.0176（std 0.2448 / 28 日）  pooled参考: 0.0280
LGB 留出段 RMSE: 0.076359  日频IC: -0.0140（std 0.2369 / 28 日）  pooled参考: -0.0039

=== 完成 ===
选中特征: D:\量化系统\src\models\selected_features_training_data_fund.json
最佳参数: D:\量化系统\src\models\best_params_training_data_fund.json
  xgb: {'n_estimators': 100, 'max_depth': 5, 'learning_rate': 0.01, 'subsample': 1.0, 'colsample_bytree': 0.8, 'min_child_weight': 10, 'reg_alpha': 1.0, 'reg_lambda': 1.0}
  lgb: {'n_estimators': 100, 'max_depth': 7, 'learning_rate': 0.01, 'num_leaves': 15, 'subsample': 0.9, 'colsample_bytree': 0.7, 'min_child_samples': 100, 'reg_alpha': 0.0, 'reg_lambda': 1.0}

```

## 步骤 train_lgb
退出码 0
```
ve for 50 rounds
  Fold 1: R2=0.05003, IC=0.27022
Training until validation scores don't improve for 50 rounds
Early stopping, best iteration is:
[17]	valid_0's l2: 0.00286045
  Fold 2: R2=0.00389, IC=0.01650
Training until validation scores don't improve for 50 rounds
  Fold 3: R2=0.00881, IC=0.11549
Training until validation scores don't improve for 50 rounds
Did not meet early stopping. Best iteration is:
[99]	valid_0's l2: 0.00519262
  Fold 4: R2=0.01738, IC=0.06368
Training until validation scores don't improve for 50 rounds
Did not meet early stopping. Best iteration is:
[91]	valid_0's l2: 0.00555513
  Fold 5: R2=0.04138, IC=0.30544

CV 平均: R2=0.02429, IC=0.15427

=== 全量训练 ===

=== 完成 ===
模型: D:\量化系统\src\models\lgb_excess10d_20261127_112615.pkl
CV R2: 0.02429, CV IC: 0.15427
特征数: 33

```

## 步骤 train_xgb
退出码 0
```
加载数据...
样本: 27321, 目标均值: -0.00000, 标准差: 0.07167
权重范围: 0.478 ~ 1.678, 均值: 1.000
训练参数来源: best_params(best_params_training_data_fund.json)

=== CV 验证 (5折) ===
  Fold 1: R2=0.08168, IC=0.28232
  Fold 2: R2=0.01012, IC=0.07837
  Fold 3: R2=0.00574, IC=0.11505
  Fold 4: R2=0.06949, IC=0.16218
  Fold 5: R2=0.05384, IC=0.33586

CV 平均: R2=0.04417, IC=0.19476

=== 全量训练 ===

=== 完成 ===
模型: D:\量化系统\src\models\xgb_excess10d_20261127_112626.pkl
CV R2: 0.04417, CV IC: 0.19476
特征数: 33

```

## 评估
- 挑战者日频留出 IC = 0.0018（std 0.2408）
- 冠军基线 = 口径无效/缺失（ic_kind=—）
- 前向台账 = 10 日 / 平均超额 0.78% / 胜率 50%
- 判定依据 = --rebootstrap：口径重建，一致性优先（日频IC 0.0018，不达 0.03 ⇒ 标记未验证，不视为已证明有效）

## 决策：晋升 ✅

## 结果
- 晋升
- --rebootstrap：口径重建，一致性优先（日频IC 0.0018，不达 0.03 ⇒ 标记未验证，不视为已证明有效）
- 冠军日频 IC = —（口径 legacy）
- 挑战者日频 IC = 0.0018
