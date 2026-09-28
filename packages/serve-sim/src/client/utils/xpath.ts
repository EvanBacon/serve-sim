import type { AxNode } from "../../ax-shared";

function getXCUIName(node: AxNode): string {
  const role = node.role || node.type || "Element";
  if (role.startsWith("XCUIElementType")) return role;
  const cleaned = role.replace(/[^a-zA-Z]/g, "");
  return `XCUIElementType${cleaned.charAt(0).toUpperCase()}${cleaned.slice(1)}`;
}

export function generateXPath(rootNode: AxNode, targetPath: string): string | null {
  const parts = targetPath.split(".");
  let current: AxNode = rootNode;
  
  if (targetPath === "Root") return `//${getXCUIName(rootNode)}`;
  
  // We need to trace from Root to targetPath using exact string matches of node.path
  // Since targetPath is e.g. "0.1.0", we build it step by step
  let currentPathStr = "";
  let xpath = "";
  
  for (let i = 0; i < parts.length; i++) {
    const isRootChild = i === 0;
    currentPathStr = isRootChild ? parts[0] : `${currentPathStr}.${parts[i]}`;
    
    // Find the child matching currentPathStr
    const childIndex = current.children?.findIndex(c => c.path === currentPathStr) ?? -1;
    if (childIndex === -1) return null; // Path broken
    
    const child = current.children![childIndex];
    const xcuiName = getXCUIName(child);
    
    // Calculate Appium 1-based index (count siblings with SAME xcuiName)
    let typeIndex = 1;
    for (let j = 0; j < childIndex; j++) {
      if (getXCUIName(current.children![j]) === xcuiName) {
        typeIndex++;
      }
    }
    
    xpath += `/${xcuiName}[${typeIndex}]`;
    current = child;
  }
  
  return `/${xpath}`;
}

export function generatePredicateString(node: AxNode): string | null {
  const xcuiName = getXCUIName(node);
  const criteria: string[] = [`type == '${xcuiName}'`];
  
  const idStr = node.id && node.id !== node.path ? node.id.replace(/'/g, "\\'") : null;
  const labelStr = node.label ? node.label.replace(/'/g, "\\'") : null;
  const valueStr = node.value ? node.value.replace(/'/g, "\\'") : null;
  
  if (idStr) {
    criteria.push(`name == '${idStr}'`);
  } else if (labelStr) {
    criteria.push(`label == '${labelStr}'`);
  } else if (valueStr) {
    criteria.push(`value == '${valueStr}'`);
  }
  
  return criteria.join(" AND ");
}

export function generateClassChain(node: AxNode): string | null {
  const xcuiName = getXCUIName(node);
  
  const idStr = node.id && node.id !== node.path ? node.id.replace(/'/g, "\\'") : null;
  const labelStr = node.label ? node.label.replace(/'/g, "\\'") : null;
  const valueStr = node.value ? node.value.replace(/'/g, "\\'") : null;
  
  if (idStr) {
    return `**/${xcuiName}[\`name == '${idStr}'\`]`;
  } else if (labelStr) {
    return `**/${xcuiName}[\`label == '${labelStr}'\`]`;
  } else if (valueStr) {
    return `**/${xcuiName}[\`value == '${valueStr}'\`]`;
  }
  
  return null;
}
