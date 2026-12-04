import path from 'node:path';

// Share the existing server write queue with host-owned source-tree links.
// Read the latest tree only inside the queue, so parallel runs preserve peers.
const queues=new Map();
export function queueTreeWrite(filePath,operation){
 const key=path.resolve(filePath).toLowerCase();
 const current=(queues.get(key)||Promise.resolve()).catch(()=>{}).then(operation);
 const tracked=current.catch(()=>{}).finally(()=>{if(queues.get(key)===tracked)queues.delete(key);});
 queues.set(key,tracked);return current;
}
