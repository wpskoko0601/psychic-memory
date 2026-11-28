# 自动迭代 20261127-110121

## 1. 冠军备份
selected_features_training_data_fund.json, best_params_training_data_fund.json, lgb_excess10d_20261123_145820.pkl, xgb_excess10d_20261123_145949.pkl

## 步骤 data
退出码 0
```
==
  旧列数 62 / 新列数 60
  仅旧文件有（2）: ['adj_close', 'factor']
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
LGB 折内 CV RMSE: 0.061924
在训练段上做最终特征选择...
  1/3 单因子 IC...
  2/3 互信息...
  3/3 RF 重要性...
  选中 33 个
XGB 留出段 RMSE: 0.076766  日频IC: 0.0150（std 0.2386 / 28 日）  pooled参考: 0.0264
LGB 留出段 RMSE: 0.076336  日频IC: -0.0120（std 0.2354 / 28 日）  pooled参考: -0.0006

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
  Fold 1: R2=0.03966, IC=0.25035
Training until validation scores don't improve for 50 rounds
Early stopping, best iteration is:
[18]	valid_0's l2: 0.00285808
  Fold 2: R2=0.00472, IC=0.02761
Training until validation scores don't improve for 50 rounds
  Fold 3: R2=0.00732, IC=0.10143
Training until validation scores don't improve for 50 rounds
Did not meet early stopping. Best iteration is:
[99]	valid_0's l2: 0.00515069
  Fold 4: R2=0.02520, IC=0.06158
Training until validation scores don't improve for 50 rounds
Did not meet early stopping. Best iteration is:
[93]	valid_0's l2: 0.00556166
  Fold 5: R2=0.04017, IC=0.31184

CV 平均: R2=0.02342, IC=0.15056

=== 全量训练 ===

=== 完成 ===
模型: D:\量化系统\src\models\lgb_excess10d_20261127_111313.pkl
CV R2: 0.02342, CV IC: 0.15056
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
  Fold 1: R2=0.09194, IC=0.30068
  Fold 2: R2=0.00501, IC=0.02342
  Fold 3: R2=0.00310, IC=0.10538
  Fold 4: R2=0.08129, IC=0.17522
  Fold 5: R2=0.05718, IC=0.33040

CV 平均: R2=0.04771, IC=0.18702

=== 全量训练 ===

=== 完成 ===
模型: D:\量化系统\src\models\xgb_excess10d_20261127_111349.pkl
CV R2: 0.04771, CV IC: 0.18702
特征数: 33

```

## 评估
- 挑战者日频留出 IC = 0.0015（std 0.2370）
- 冠军基线 = 口径无效/缺失（ic_kind=—）
- 前向台账 = 10 日 / 平均超额 0.78% / 胜率 50%
- 判定依据 = --rebootstrap：口径变更（复权/日频IC）重建基线，日频IC 0.0015 vs 绝对下限 0.03

## 决策：保留冠军 🛡
挑战者产物已归档 challenger/。

## 结果
- 保留冠军
- --rebootstrap：口径变更（复权/日频IC）重建基线，日频IC 0.0015 vs 绝对下限 0.03
- 冠军日频 IC = —（口径 legacy）
- 挑战者日频 IC = 0.0015
