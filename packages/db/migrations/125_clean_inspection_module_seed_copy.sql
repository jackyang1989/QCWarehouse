-- Append-only migration: remove hardcoded draft pricing text from unmodified default inspection_modules rows
-- so customer UI displays live pricing_books rates only.

UPDATE inspection_modules AS m
SET
  name_zh = v.name_zh,
  name_en = v.name_en,
  description_zh = v.description_zh,
  description_en = v.description_en,
  updated_at = now()
FROM (
  VALUES
    (
      'M01',
      '基础外观与做工检查',
      'Base Appearance & Workmanship Check',
      '整体外观、明显污渍、破损孔洞、表面异常、脱线、线头、跳针、开线爆缝、明显左右不对称、明显变形、商品身份/款式/颜色/尺码标签基础核对及缺陷必要拍照（含于基础复杂度定价，基础项不通过附加模块重复收费）。',
      'Overall appearance, stains, holes, surface flaws, skipped stitches, open seams, symmetry, basic label/SKU verification, and mandatory defect photos (included in base complexity pricing; never double-billed).'
    ),
    (
      'M02',
      '尺寸测量',
      'Dimension Measurement',
      '支持多档位关键点位测量、额外点位加测、单位换算及公差对照，按品类动态测量图谱执行。',
      'Supports tiered key-point POM measurement, extra points, unit conversion, and tolerance checks using category measurement diagrams.'
    ),
    (
      'M03',
      '颜色检查与参考对比',
      'Color Check & Reference Comparison',
      '客户声明颜色核对、同SKU件间一致性、与确认样视觉颜色对比、主辅拼色及左右部件/批次色差观察。',
      'Customer color verification, intra-SKU shade consistency, golden-sample visual match, main vs trim shading, and panel/batch shade variance.'
    ),
    (
      'M04',
      '面料外观及手感检查',
      'Fabric Appearance & Handfeel Check',
      '面料外观、表面纹理、织法观察、粗细厚薄感、手感对比、毛羽及明显起球、与确认样手感比对及标签标注成分文本核对。',
      'Fabric surface texture, weave observation, thickness/handfeel comparison, fuzzing/pilling, reference match, and label fiber text check.'
    ),
    (
      'M05',
      '重量及面料克重',
      'Garment Weight & Fabric GSM',
      '区分整件成品服装实称重量与圆盘破坏性面料 GSM 测定（破坏性测克重须经客户单独授权）。',
      'Separates finished garment gross weight measurement from destructive circular-cutter fabric GSM testing (destructive GSM requires separate customer authorization).'
    ),
    (
      'M06',
      '辅料及功能检查',
      'Trims, Hardware & Functional Testing',
      '拉链、纽扣、按扣、魔术贴、抽绳、松紧带、调节扣、肩带、挂钩、金属装饰及可拆卸部件专项核查与手工开合功能测试。',
      'Zippers, buttons, snaps, Velcro, drawcords, elastic, adjusters, straps, hooks, metal trims, and detachable-part inspection & manual functional checks.'
    ),
    (
      'M07',
      '标签、印花及刺绣',
      'Labels, Print & Embroidery Verification',
      '品牌标、尺码标、洗水唛、成分/产地标、吊牌、条码核对，及印花位置完整性/刺绣线头设计比对。',
      'Brand/size/care/fiber/origin labels, hangtags & barcodes, plus print registration/integrity and embroidery vs design comparison.'
    ),
    (
      'M08',
      '包装检查',
      'Packaging Inspection',
      '分别管理单件折叠/透明袋/防护袋/包装标签/配件，与外箱箱唛/装箱数量/箱体状态检查，清晰区分件与箱计费单位。',
      'Separates individual garment folding/polybag/stickers/accessories from master carton marks/pack count/box state, with clear per-piece vs per-carton billing.'
    ),
    (
      'M09',
      '专项照片服务',
      'Dedicated Commercial Photo Service',
      '满足客户额外指定角度或局部商业拍摄；基础模块已含照片、检测必要证据及异常缺陷照不重复收费。',
      'Additional customer-requested angles or macro detail shots; base, mandatory check, and defect photos are never double-billed.'
    ),
    (
      'M10',
      '视频证据及功能演示',
      'Video Evidence & Functional Demo',
      '商品整体/正反面展示、拉链纽扣动态测试、面料细节、特定缺陷、确认样同框及指定演示拍摄。',
      '360/front-back clip, dynamic zipper/button demo, fabric motion, defect clip, reference comparison, and custom demo video capture.'
    )
) AS v(code, name_zh, name_en, description_zh, description_en)
WHERE m.code = v.code
  AND m.is_seed_default = true
  AND m.admin_modified = false;
