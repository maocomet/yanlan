import { DoubleSide, FrontSide, LineBasicMaterial, MeshBasicMaterial } from 'three';

const surface = (color, flexible = false) => new MeshBasicMaterial({
  color, side: flexible ? DoubleSide : FrontSide, polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 1,
});
const stroke = color => new LineBasicMaterial({ color });

export function studyMaterials() {
  return {
    wall: surface('#232323'), sideWall: surface('#2a2a2a'), ceiling: surface('#303030'), floor: surface('#272727'), wallEdge: stroke('#515151'), floorEdge: stroke('#555555'),
    wood: surface('#3b3b3b'), board: surface('#343434'), back: surface('#242424'), woodEdge: stroke('#949494'),
    bookEdge: stroke('#acacac'), spines: ['#434343', '#606060', '#505050'].map(color => surface(color, true)),
    page: surface('#d6d6d6', true), leaf: surface('#ebebeb', true), pageEdge: stroke('#909090'), ink: stroke('#707070'),
    pick: new MeshBasicMaterial({ visible: false }),
  };
}
