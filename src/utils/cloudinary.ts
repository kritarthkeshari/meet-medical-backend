import { v2 as cloudinary } from 'cloudinary';
import { CloudinaryStorage } from 'multer-storage-cloudinary';
import multer from 'multer';

cloudinary.config({
  cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
  api_key: process.env.CLOUDINARY_API_KEY,
  api_secret: process.env.CLOUDINARY_API_SECRET,
});

// Configure Multer Storage Engine for Cloudinary
const storage = new CloudinaryStorage({
  cloudinary: cloudinary,
  params: async (req, file) => {
    const folderName = 'docnity_uploads';
    const isPdf = file.mimetype === 'application/pdf' || file.originalname.toLowerCase().endsWith('.pdf');
    
    if (isPdf) {
      return {
        folder: folderName,
        resource_type: 'raw',
      };
    }

    return {
      folder: folderName,
      allowed_formats: ['jpg', 'png', 'jpeg', 'mp4'],
      resource_type: 'auto',
    };
  },
});

export const upload = multer({ storage: storage });
export { cloudinary };
