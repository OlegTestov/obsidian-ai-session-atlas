/* exported recordWorkspaceOps, stepWorkspaceHistory -- used by workspace controls */
const workspaceUndoStack = [];
const workspaceRedoStack = [];

function workspaceInverse(ops, {boards,results}) {
  const inverse = [];
  const afterItems = new Set(boards.flatMap(board => board.slots.map(workspaceItemId)));
  const restore = item => item && (afterItems.has(item.item) ? item.item : {restore:item});
  ops.forEach((op,index) => {
    const result = results[index];
    switch (op.op) {
      case "assign": {
        const undo = result.changes.filter(change => workspaceItemId(change.before) !== change.after)
          .map(change => ({board:change.board,index:change.index,expect:change.after,value:restore(change.before)}));
        if (undo.length) inverse.unshift({op:"assign",changes:undo});
        break;
      }
      case "rename":
        if (result.before !== result.after) inverse.unshift({op:"rename",board:result.board,
          name:result.before,from:result.after});
        break;
      case "resize": {
        const {before:board,after:shape} = result;
        if (board.columns === shape.columns && board.rows === shape.rows) break;
        const resize = {op:"resize",board:board.id,columns:board.columns,rows:board.rows,
          from:[shape.columns,shape.rows],drop:[]};
        const restoreSlots = board.slots.flatMap((item,index) => item && index >= shape.slots.length
          ? [{board:board.id,index,expect:null,value:restore(item)}] : []);
        inverse.unshift(resize,...(restoreSlots.length ? [{op:"assign",changes:restoreSlots}] : []));
        break;
      }
      case "create":
        inverse.unshift({op:"delete",board:result.board,from:result.after});
        break;
      case "delete": {
        const board = result.before;
        inverse.unshift({op:"create",name:board.name,columns:board.columns,rows:board.rows,at:result.at,
          restore:{id:board.id,slots:board.slots}});
        break;
      }
    }
  });
  return inverse;
}

async function recordWorkspaceOps(ops, generation = workspaceState.generation) {
  const data = await commitWorkspaceOps(ops,generation);
  const inverse = workspaceInverse(ops,data);
  if (inverse.length) {
    workspaceUndoStack.push({ops:inverse,generation});
    workspaceRedoStack.length = 0;
  }
  refreshWorkspaceEditor();
  return data;
}

async function stepWorkspaceHistory(redo) {
  const context = manager;
  if (!context || context.busy) return;
  const [from,to] = redo ? [workspaceRedoStack,workspaceUndoStack] : [workspaceUndoStack,workspaceRedoStack];
  const entry = from.at(-1);
  if (!entry) return;
  context.busy = true;
  try {
    const data = await commitWorkspaceOps(entry.ops,entry.generation);
    const inverse = workspaceInverse(entry.ops,data);
    from.pop();
    if (inverse.length) to.push({ops:inverse,generation:entry.generation});
    context.selection = null;
    context.status.textContent = workspaceText(redo ? "redone" : "undone");
  } catch (error) {
    context.status.textContent = error.message;
    if (!workspaceState.skew && [409,410].includes(error.status)) {
      context.status.append(" ",workspaceButton("skipHistory", () => {
        if (from.at(-1) === entry) from.pop();
        context.status.textContent = workspaceText("help");
        paintWorkspaceSelection();
      }));
    }
  } finally {
    context.busy = false;
    refreshWorkspaceEditor();
    paintWorkspaceSelection();
  }
}
