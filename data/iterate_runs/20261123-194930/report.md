# 自动迭代 20261123-194930

## 1. 冠军备份
selected_features_training_data_fund.json, best_params_training_data_fund.json, lgb_excess10d_20261123_145820.pkl, xgb_excess10d_20261123_145949.pkl

## 步骤 data
退出码 0
```
29944 行）

=== 4/4 新旧结构对比 ===
  旧列数 73 / 新列数 73
  列集合完全一致
  amount_ratio_5_20_neutral: 原始-中性相关 旧=0.5534 → 新=0.5534
  dividend_yield_neutral: 原始-中性相关 旧=0.9623 → 新=0.9623
  ma_position_20_neutral: 原始-中性相关 旧=0.9036 → 新=0.9036
  momentum_20_neutral: 原始-中性相关 旧=0.9051 → 新=0.9051
  net_margin_neutral: 原始-中性相关 旧=0.9971 → 新=0.9971
  op_margin_neutral: 原始-中性相关 旧=0.9971 → 新=0.9971
  pb_lf_neutral: 原始-中性相关 旧=0.8955 → 新=0.8955
  pcf_ttm_neutral: 原始-中性相关 旧=0.9947 → 新=0.9947
  pe_ttm_neutral: 原始-中性相关 旧=0.9952 → 新=0.9952
  profit_yoy_neutral: 原始-中性相关 旧=0.9956 → 新=0.9956
  ps_ttm_neutral: 原始-中性相关 旧=0.9686 → 新=0.9686
  revenue_yoy_neutral: 原始-中性相关 旧=0.9752 → 新=0.9752
  roa_neutral: 原始-中性相关 旧=0.8956 → 新=0.8956
  roe_neutral: 原始-中性相关 旧=0.8879 → 新=0.8879
  volatility_20_neutral: 原始-中性相关 旧=0.7606 → 新=0.7606

完成

```

## 步骤 select_tune
退出码 0
```
0.01, 'num_leaves': 100, 'subsample': 0.7, 'colsample_bytree': 0.7, 'min_child_samples': 50, 'reg_alpha': 0.5, 'reg_lambda': 0.1}
LGB 折内 CV RMSE: 0.063477
在训练段上做最终特征选择...
  1/3 单因子 IC...
  2/3 互信息...
  3/3 RF 重要性...
  选中 56 个
XGB 留出段 RMSE: 0.068527  IC: 0.2356
LGB 留出段 RMSE: 0.066516  IC: 0.2837

=== 完成 ===
选中特征: D:\量化系统\src\models\selected_features_training_data_fund.json
最佳参数: D:\量化系统\src\models\best_params_training_data_fund.json
  xgb: {'n_estimators': 300, 'max_depth': 7, 'learning_rate': 0.05, 'subsample': 0.9, 'colsample_bytree': 0.7, 'min_child_weight': 1, 'reg_alpha': 0.5, 'reg_lambda': 1.0}
  lgb: {'n_estimators': 300, 'max_depth': -1, 'learning_rate': 0.01, 'num_leaves': 100, 'subsample': 0.7, 'colsample_bytree': 0.7, 'min_child_samples': 50, 'reg_alpha': 0.5, 'reg_lambda': 0.1}

```

## 步骤 train_lgb
退出码 0
```
idation scores don't improve for 50 rounds
Early stopping, best iteration is:
[32]	valid_0's l2: 0.00295274
  Fold 2: R2=0.01249, IC=0.06232
Training until validation scores don't improve for 50 rounds
Did not meet early stopping. Best iteration is:
[300]	valid_0's l2: 0.00528469
  Fold 3: R2=0.03867, IC=0.24106
Training until validation scores don't improve for 50 rounds
Did not meet early stopping. Best iteration is:
[300]	valid_0's l2: 0.00406274
  Fold 4: R2=0.24376, IC=0.40177
Training until validation scores don't improve for 50 rounds
Early stopping, best iteration is:
[217]	valid_0's l2: 0.00395329
  Fold 5: R2=0.21398, IC=0.33790

CV 平均: R2=0.14383, IC=0.27091

=== 全量训练 ===

=== 完成 ===
模型: D:\量化系统\src\models\lgb_excess10d_20261123_195743.pkl
CV R2: 0.14383, CV IC: 0.27091
特征数: 56

```

## 步骤 train_xgb
退出码 0
```
加载数据...
样本: 24590, 目标均值: -0.00000, 标准差: 0.07025
权重范围: 0.483 ~ 1.725, 均值: 1.000

=== CV 验证 (5折) ===
  Fold 1: R2=0.21169, IC=0.29532
  Fold 2: R2=0.01373, IC=0.08069
  Fold 3: R2=0.05228, IC=0.34940
  Fold 4: R2=0.27011, IC=0.47384
  Fold 5: R2=0.25819, IC=0.35578

CV 平均: R2=0.16120, IC=0.31101

=== 全量训练 ===

=== 完成 ===
模型: D:\量化系统\src\models\xgb_excess10d_20261123_195817.pkl
CV R2: 0.16120, CV IC: 0.31101
特征数: 56

```

## 评估
- 挑战者留出段 IC = 0.2596
- 冠军基线（manifest）= 0.2691
- 门槛 = +0.02

## 决策：保留冠军 🛡
挑战者产物已归档 challenger/。

## 结果
- 保留冠军
- 冠军留出段 IC = 0.2691
- 挑战者留出段 IC = 0.2596
