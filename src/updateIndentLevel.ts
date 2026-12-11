import { clamp } from './ui/clamp';
import { compareNumber } from './compareNumber';
import { consolidateListNodes } from './consolidateListNodes';
import { isListNode } from './isListNode';
import { transformAndPreserveTextSelection } from './transformAndPreserveTextSelection';

import { EditorState, Transaction } from 'prosemirror-state';
import { BLOCKQUOTE, HEADING, LIST_ITEM, PARAGRAPH } from './NodeNames';
import { Fragment, Schema } from 'prosemirror-model';
import { Transform } from 'prosemirror-transform';
import { EditorView } from 'prosemirror-view';
import { getSelectionRange, isColumnCellSelected, getSelectedCellPositions, findParagraphsInNode } from './isNodeSelectionForNodeType';

const MIN_INDENT_LEVEL = 0;
const MAX_INDENT_LEVEL = 7;

type UpdateIntendType = {
  tr: Transform;
  docChanged: boolean;
};

export type IndentMode = 'delta' | 'absolute';

export type UpdateIndentOptions = {
  mode?: IndentMode;
};

function numericIndent(value: unknown): number {
  const numericValue = Number(value);
  return Number.isFinite(numericValue) ? numericValue : 0;
}

function targetIndent(
  currentIndent: unknown,
  delta: number,
  mode: IndentMode
): number {
  const numericDelta = numericIndent(delta);
  const target = mode === 'absolute'
    ? numericDelta
    : numericIndent(currentIndent) + numericDelta;
  return clamp(MIN_INDENT_LEVEL, target, MAX_INDENT_LEVEL);
}

function listIndentNeedsUpdate(
  tr: Transform,
  pos: number,
  delta: number,
  mode: IndentMode
): boolean {
  const listNode = tr.doc?.nodeAt(pos);
  if (!listNode || !isListNode(listNode)) {
    return false;
  }
  return targetIndent(listNode.attrs.indent, delta, mode) !== numericIndent(listNode.attrs.indent);
}

export function updateIndentLevel(
  state: EditorState,
  tr: Transform,
  schema: Schema,
  delta: number,
  view: EditorView,
  options?: UpdateIndentOptions
): UpdateIntendType {
  const { doc, selection } = tr as Transaction;
  if (!doc || !selection) {
    return { tr, docChanged: false };
  }

  const mode = options?.mode ?? 'delta';
  const { nodes } = schema;
  const listNodePoses = [];
  const blockquote = nodes[BLOCKQUOTE];
  const heading = nodes[HEADING];
  const paragraph = nodes[PARAGRAPH];
  const allowedNodeTypes = new Set([blockquote, heading, paragraph]);
  let docChanged = false;
  if (isColumnCellSelected(selection)) {
    const positions = getSelectedCellPositions(selection);
    if (positions.length > 0) {
      positions.forEach(pos => {
        const node = tr.doc.nodeAt(pos);
        if (!node) return;
        findParagraphsInNode(node, pos, (paraNode, paraPos) => {
          if (allowedNodeTypes.has(paraNode.type)) {
            const result = setNodeIndentMarkup(state, tr, paraPos, delta, view, options);
            tr = result.tr;
            docChanged = docChanged || result.docChanged;
          } else if (isListNode(paraNode)) {
            // List is tricky, we'll handle it later.
            listNodePoses.push(paraPos);
          }
        });
      });
    }
  }
  else {
    const { from, to } = getSelectionRange(selection);
    doc.nodesBetween(from, to, (node, pos) => {
      const nodeType = node.type;
      if (allowedNodeTypes.has(nodeType)) {
        const result = setNodeIndentMarkup(state, tr, pos, delta, view, options);
        tr = result.tr;
        docChanged = docChanged || result.docChanged;
        return false;
      } else if (isListNode(node)) {
        // List is tricky, we'll handle it later.
        listNodePoses.push(pos);
        return false;
      }
      return true;
    });
  }


  if (!listNodePoses.length) {
    return { tr, docChanged };
  }

  const hasListIndentChange = listNodePoses.some((pos) =>
    listIndentNeedsUpdate(tr, pos, delta, mode)
  );
  if (!hasListIndentChange) {
    return { tr, docChanged };
  }

  let listDocChanged = false;
  tr = transformAndPreserveTextSelection(tr, schema, (memo) => {
    const { schema } = memo;
    let tr2 = memo.tr;
    [...listNodePoses]
      .sort(compareNumber)
      .reverse()
      .forEach((pos) => {
        tr2 = setListNodeIndent(state, tr2, schema, pos, delta, options);
        listDocChanged = true;
      });
    if (listDocChanged) {
      tr2 = consolidateListNodes(tr2 as Transaction);
    }
    return tr2;
  });

  return { tr, docChanged: docChanged || listDocChanged };
}

export function setListNodeIndent(
  state: EditorState,
  tr: Transform,
  schema: Schema,
  pos: number,
  delta: number,
  options?: UpdateIndentOptions
): Transform {
  const listItem = schema.nodes[LIST_ITEM];
  const listNode = tr?.doc?.nodeAt(pos);
  if (!listItem || !listNode) {
    return tr;
  }

  const mode = options?.mode ?? 'delta';
  const indentNew = targetIndent(listNode.attrs.indent, delta, mode);
  if (indentNew === numericIndent(listNode.attrs.indent)) {
    return tr;
  }

  const { from, to } = (tr as Transaction).selection;

  // [FS] IRAD-947 2020-05-19
  // Fix for Multi-level lists lose multi-levels when indenting/de-indenting
  // Earlier they checked the to postion value to >= pos + listNode.nodeSize
  // It wont satisfy the list hve childrens

  if (from <= pos && to >= pos) {
    return setNodeIndentMarkup(state, tr, pos, delta, undefined, options).tr;
  }

  const listNodeType = listNode.type;

  // listNode is partially selected.
  const itemsBefore = [];
  const itemsSelected = [];
  const itemsAfter = [];

  tr.doc.nodesBetween(pos, pos + listNode.nodeSize, (itemNode, itemPos) => {
    if (itemNode.type === listNodeType || itemNode.type !== listItem) {
      return true;
    }

    const listItemNode = listItem.create(
      itemNode.attrs,
      itemNode.content,
      itemNode.marks
    );
    if (itemPos + itemNode.nodeSize <= from) {
      itemsBefore.push(listItemNode);
    } else if (itemPos > to) {
      itemsAfter.push(listItemNode);
    } else {
      itemsSelected.push(listItemNode);
    }
    return false;
  });

  tr = tr.delete(pos, pos + listNode.nodeSize);
  if (itemsAfter.length) {
    const listNodeNew = listNodeType.create(
      listNode.attrs,
      Fragment.from(itemsAfter)
    );
    tr = tr.insert(pos, Fragment.from(listNodeNew));
  }

  if (itemsSelected.length) {
    const listNodeAttrs = {
      ...listNode.attrs,
      indent: indentNew,
    };
    const listNodeNew = listNodeType.create(
      listNodeAttrs,
      Fragment.from(itemsSelected)
    );
    tr = tr.insert(pos, Fragment.from(listNodeNew));
  }

  if (itemsBefore.length) {
    const listNodeNew = listNodeType.create(
      listNode.attrs,
      Fragment.from(itemsBefore)
    );
    tr = tr.insert(pos, Fragment.from(listNodeNew));
  }

  return tr;
}

export function setNodeIndentMarkup(
  _state: EditorState,
  tr: Transform,
  pos: number,
  delta: number,
  _view?: EditorView,
  options?: UpdateIndentOptions
): UpdateIntendType {
  if (!tr.doc) {
    return { tr, docChanged: false };
  }
  const node = tr.doc.nodeAt(pos);
  if (!node) {
    return { tr, docChanged: false };
  }
  const mode = options?.mode ?? 'delta';
  const indent = targetIndent(node.attrs.indent || 0, delta, mode);
  const currentIndent = numericIndent(node.attrs.indent || 0);

  if (indent === currentIndent) {
    return { tr, docChanged: false };
  }
  const nodeAttrs = {
    ...node.attrs,
    indent,
    overriddenIndent: indent !== currentIndent,
    overriddenIndentValue: (indent !== currentIndent) ? indent : null
  };
  tr = tr.setNodeMarkup(pos, node.type, nodeAttrs, node.marks);
  return { tr, docChanged: true };
}
