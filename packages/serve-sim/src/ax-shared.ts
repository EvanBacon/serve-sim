export const AX_UNAVAILABLE_ERROR = "Accessibility unavailable on this simulator.";

export interface AxRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface AxElement {
  id: string;
  path: string;
  label: string;
  value: string;
  role: string;
  type: string;
  enabled: boolean;
  frame: AxRect;
}

export interface AxNode extends AxElement {
  children?: AxNode[];
}

export interface AxSnapshot {
  screen: { width: number; height: number };
  elements: AxElement[];
  tree?: AxNode;
  errors?: string[];
}
