require('dotenv').config();

const mongoose = require('mongoose');
const { createApp } = require('./app');

const mongoUri = process.env.MONGO_URI || 'mongodb://127.0.0.1:27017/email-blaster';
mongoose.connect(mongoUri)
    .then(() => console.log('Connected to MongoDB'))
    .catch(err => console.error('MongoDB Connection Error:', err));

const app = createApp();

const port = process.env.PORT || 5000;
app.listen(port, () => {
    console.log(`Server is running on port ${port}`);
});
