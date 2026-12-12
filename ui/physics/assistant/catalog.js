export const modelCatalog = {
  pendulum: { name: '单摆', note: '悬点固定，摆球沿圆弧往返。', yaw: 0.17, pitch: 0.12 },
  prism: { name: '三棱镜', note: '棱镜缓慢转动，露出两端的三角形和侧面的排线。', yaw: 0.66, pitch: 0.29 },
  knot: { name: '环面纽结', note: '闭合曲线绕环面作三次穿行。', yaw: 0.23, pitch: 0.27 },
  helicoid: { name: '螺旋面', note: '一条直线绕轴旋转，同时沿轴上升。', yaw: 0.45, pitch: 0.20 },
  hyperboloid: { name: '单叶双曲面', note: '两组斜直线经过双曲面的腰部。', yaw: 0.30, pitch: 0.17 },
  spring: { name: '弹簧振子', note: '弹簧的圈数固定，末端的重块沿竖轴往返。', yaw: 0.27, pitch: 0.13 },
};
export const modelIds = Object.keys(modelCatalog);
