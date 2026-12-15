import hashlib,json,sys
import numpy as np
import onnxruntime as ort
from tokenizers import Tokenizer

def encoder():
    for path, expected in [('model_quantized.onnx','66fc00f5f29afcaff34092e1bdd20008ca3918265a82fb9695a551e510cc4ebc'),
                           ('tokenizer.json','b60b6b43406a48bf3638526314f3d232d97058bc93472ff2de930d43686fa441')]:
        with open(path,'rb') as f:
            if hashlib.file_digest(f,'sha256').hexdigest()!=expected:
                raise ValueError('incompatible frozen encoder')
    tok=Tokenizer.from_file('tokenizer.json')
    tok.enable_truncation(max_length=128)
    tok.enable_padding(pad_id=1,pad_token='<pad>')
    options=ort.SessionOptions()
    options.intra_op_num_threads=2
    session=ort.InferenceSession('model_quantized.onnx',options,providers=['CPUExecutionProvider'])
    def encode(texts):
        tokens=tok.encode_batch(texts)
        ids=np.array([t.ids for t in tokens],dtype=np.int64)
        mask=np.array([t.attention_mask for t in tokens],dtype=np.int64)
        feed=dict(input_ids=ids,attention_mask=mask,token_type_ids=np.zeros_like(ids))
        hidden=session.run(None,{i.name:feed[i.name] for i in session.get_inputs()})[0]
        pooled=(hidden*mask[:,:,None]).sum(axis=1)
        return pooled/np.maximum(1e-10,np.linalg.norm(pooled,axis=1,keepdims=True))
    return encode


if __name__ == '__main__':
    encode=encoder()
    for line in sys.stdin:
        texts=json.loads(line)
        if not 3<=len(texts)<=33 or any(not isinstance(t,str) or len(t)>8192 for t in texts):
            raise ValueError('invalid comparison')
        vectors=encode(texts)
        similarities=vectors[1:]@vectors[0]
        print(json.dumps((similarities[0]-similarities[1:]).tolist(),allow_nan=False),flush=True)

