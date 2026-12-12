export const commercialPhotoSubjects = {
  left_side: ["左侧面", "Left side"],
  right_side: ["右侧面", "Right side"],
  interior: ["内侧", "Interior"],
  collar: ["领口细节", "Collar detail"],
  cuff: ["袖口细节", "Cuff detail"],
  hem: ["下摆细节", "Hem detail"],
  lining: ["内衬细节", "Lining detail"],
  seam: ["接缝细节", "Seam detail"],
  zipper: ["拉链细节", "Zipper detail"],
  button: ["纽扣细节", "Button detail"],
  print: ["印花细节", "Print detail"],
  embroidery: ["刺绣细节", "Embroidery detail"],
  packaging: ["包装展示", "Packaging presentation"],
} as const;

export type CommercialPhotoSubject = keyof typeof commercialPhotoSubjects;

export const commercialPhotoPackSize = 5;
export const maximumCommercialPhotos = 50;
